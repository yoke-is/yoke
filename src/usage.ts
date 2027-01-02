// Anonymous usage in the window: the note that asks once, the switch in Settings, and telling the
// Mac which feature was used. The Mac decides whether anything is counted (src-tauri/src/usage.rs).
import { call, render, selectedProject, state } from "./app";
import { onCalled, onFailed, onUsed, type Problem } from "./called";
import { closeX } from "./components/closeX";
import { modal } from "./components/modal";
import { button, h } from "./dom";
import { guestWindow, isGuestIn } from "./role";
import { signedInYet } from "./signin";
import { agentsSeen, featureOf, pageOf, problemOf, type Page } from "./usageLogic";
import { voiceOn } from "./voicePrefs";

interface UsageView { available: boolean; on: boolean; ask: boolean; sent: boolean }

/** How often a window in front says it is in use. */
const IN_USE_MS = 10 * 60_000;
/** The note has to have been in sight this long before the Mac sends anything unanswered. */
const READING_MS = 10 * 60_000;
/** How often to look whether it is. */
const LOOK_MS = 1000;
/** How long the first of those waits for every project's agents. */
const LOADING_MS = 60_000;

let view: UsageView | null = null;
let page: Page | null = null;
/** A draw came whose page isn't looked at yet. */
let drawn = false;
let telling = false;
/** The Mac knows the note is up; until then it counts nothing, so nothing is reported. */
let seen = false;
let readFor = 0;
let looking: ReturnType<typeof setInterval> | undefined;
/** The setup went to the Mac once since sharing was on. */
let told = false;
/** When this window began to count. */
let since = 0;
/** Draws the open Settings section again. */
let redraw: ((said: string) => void) | null = null;
let saving = false;
/** Why the note's answer couldn't be saved. The note stays up with it, whatever holds for now. */
let problem: string | null = null;
/** Closed with that still so: not shown again until Yoke is reopened. */
let closed = false;
/** Whether sharing was on when the note came up, which is what it says and asks. */
let was: boolean | null = null;
let built: { el: HTMLElement; guest: boolean } | null = null;
let timer: ReturnType<typeof setInterval> | undefined;

const quietly = (cmd: string, args?: Record<string, unknown>) => void call(cmd, args).catch(() => {});

const counting = () => !!view?.on && (!view.ask || seen);

export async function startUsage(): Promise<void> {
  if (timer) return;
  try {
    view = await call<UsageView>("usage_view");
  } catch {
    return;
  }
  if (!view?.available) return;
  const count = (feature: string | null) => {
    if (feature && counting()) quietly("usage_count", { feature });
  };
  const wrong = (kind: Problem | null) => {
    if (kind && counting()) quietly("usage_problem", { kind });
  };
  onCalled((cmd, result) => {
    count(featureOf(cmd, result));
    wrong(problemOf(cmd, result));
  });
  onUsed(count);
  onFailed(wrong);
  since = Date.now();
  timer = setInterval(inUse, IN_USE_MS);
  if (view.ask) looking = setInterval(look, LOOK_MS);
  window.addEventListener("focus", inUse);
  inUse();
  render();
}

/** Points from one edge to the other, both included, no further apart than `step`. */
function across(from: number, to: number, step: number): number[] {
  const at = [to - 1];
  for (let x = from + 1; x < to - 1; x += step) at.push(x);
  return at;
}

/** Whether the note can be read now, all of it: asked of the page, since much else can come over it.
 *  Another app's window can too, and the page can't tell, so Yoke has to be in front. */
function inSight(note: HTMLElement): boolean {
  if (!note.isConnected || document.visibilityState !== "visible" || !document.hasFocus()) return false;
  // Presses go through a toast, so asking what is at a point doesn't find it.
  const box = note.getBoundingClientRect();
  const under = (t: DOMRect) => t.left < box.right && t.right > box.left && t.top < box.bottom && t.bottom > box.top;
  if ([...document.querySelectorAll(".toast")].some((t) => under(t.getBoundingClientRect()))) return false;
  return [...note.children].every((part) => {
    const { left, right, top, bottom } = part.getBoundingClientRect();
    // Closer together than two lines of text, so nothing can hide one between them.
    return across(top, bottom, 8).every((y) => across(left, right, 40).every((x) => note.contains(document.elementFromPoint(x, y))));
  });
}

function look() {
  if (!view?.ask) return clearInterval(looking);
  if (!built || !inSight(built.el)) return;
  readFor += LOOK_MS;
  const readable = readFor >= READING_MS;
  if (telling || (seen && !readable)) return;
  telling = true;
  // One that fails is told again at the next look.
  void call("usage_noted", { readable }).then(() => {
    if (readable) clearInterval(looking);
    seen = true;
    pageDrawn();
  }, () => {}).finally(() => (telling = false));
}

function inUse() {
  if (!counting() || !document.hasFocus()) return;
  const signedIn = signedInYet();
  if (!state.loaded || signedIn === undefined) return;
  // Not while the agents are still being read, or the day would say none. A project nobody opened, or
  // on a Mac that doesn't answer, may never get a status, so that wait ends.
  if (Date.now() - since < LOADING_MS && state.projects.some((p) => (state.status.get(p.id) ?? "loading") === "loading")) return;
  told = true;
  const host = (id: string) => state.projects.find((p) => p.id === id)?.kitchen?.host;
  quietly("usage_day", { ...agentsSeen([...state.status].flatMap(([id, s]) => (isGuestIn(id) ? [] : [[host(id), s] as const]))), signedIn, voice: voiceOn() });
}

/** Counts a page once each time the window turns to it. Called by every draw. */
export function pageDrawn(): void {
  if (!told) inUse();
  if (drawn) return;
  drawn = true;
  // Going somewhere can take several draws, the first of them of the page that was last open. The
  // person sees only where it ends.
  queueMicrotask(() => {
    drawn = false;
    countPage();
  });
}

function countPage() {
  const now = pageOf(state.mode, state.view, !!selectedProject());
  if (now === page || !view || (view.ask && !seen)) return;
  page = now;
  if (now && view.on) quietly("usage_count", { feature: now });
}

export const usageView = (): Readonly<UsageView> | null => view;

/** Saves the choice. The switch shows what the Mac holds, also after a save that failed. */
export async function setUsage(on: boolean): Promise<string | null> {
  let why: string | null = null;
  try {
    await call("usage_set", { on });
    told = false;
  } catch (e) {
    why = (e as { message?: string } | null)?.message ?? "That couldn't be saved. Try again.";
  }
  try {
    view = await call<UsageView>("usage_view");
  } catch {
    // Keep what was read last.
  }
  return why;
}

async function answer(on: boolean) {
  if (saving) return;
  saving = true;
  render();
  problem = await setUsage(on);
  saving = false;
  redraw?.(problem ?? "");
  render();
}

export const USAGE_SENT = "Yoke sends which features and sections of Settings you use and how often, including how often you search, answer something in your Inbox or make a page public (never what), how many hours a day Yoke is in front, how many projects, agents and people you have (as ranges, such as 2-5), which kinds of agents, whether you're signed in and have AI and voice on, that an update, a sign-in or a deploy failed (never the error), when Yoke is installed, opened or updated, your Yoke and macOS versions and your Mac's chip. It goes with a random id for this install.";
export const USAGE_NEVER = "It never sends messages, names, files, tasks, project names, links or your account.";

/** The note that asks, until it is answered. `covered`: another notice has the window. */
export function usageNote(covered: boolean): HTMLElement | null {
  if (covered || closed || !view?.available || !(view.ask || problem)) return null;
  const on = (was ??= view.on);
  // The same element throughout, so a redraw or a save that failed keeps the keyboard's place.
  const guest = guestWindow();
  if (built?.guest !== guest) built = { el: noteEl(on, guest), guest };
  const actions = built.el.querySelector<HTMLElement>(".actions")!;
  for (const b of actions.children) b.setAttribute("aria-disabled", String(saving));
  const said = built.el.querySelector(".notice");
  // Gone while it saves, so the same reason again is read out again.
  const say = saving ? null : problem;
  if ((said?.textContent ?? null) !== say) {
    said?.remove();
    if (say) actions.before(h("p", { class: "notice", role: "alert" }, say));
  }
  return built.el;
}

function noteEl(on: boolean, guest: boolean): HTMLElement {
  const choice = (label: string, to: boolean) => button(label, () => void answer(to), "btn");
  return h(
    "div",
    { class: "update-prompt usage-note", role: "dialog", "aria-label": "Anonymous usage" },
    // Closing it keeps things as they are.
    closeX(() => {
      if (!problem) return void answer(on);
      closed = true;
      render();
    }),
    h("p", {}, h("strong", {}, on ? "Yoke shares anonymous usage." : "Share anonymous usage?"), " It shows the Yoke team what helps and what to fix."),
    h("p", {}, USAGE_SENT),
    h("p", {}, `${USAGE_NEVER} You can change this ${guest ? "in the menu at the bottom of the sidebar," : "in Settings"} under Anonymous usage.`),
    h("div", { class: "actions" }, on ? choice("Turn off", false) : choice("Don't share", false), on ? choice("OK", true) : choice("Share", true)),
  );
}

/** Settings' section, or none in a copy of Yoke that never shares. */
export function usageSection(): HTMLElement | null {
  if (!view?.available) return null;
  const section = h("section", { class: "usage-settings" });
  let said = "";
  /** The choice that couldn't be saved. */
  let failed: boolean | null = null;
  const choose = (on: boolean) => {
    // Drawing again replaces what was pressed; the keyboard stays on the switch.
    const held = section.contains(document.activeElement);
    void setUsage(on).then((why) => {
      failed = why ? on : null;
      if (!why) problem = null;
      said = why ?? (on ? "Saved. Yoke shares anonymous usage from now on." : "Saved. Yoke stopped, and deleted everything not sent yet.");
      draw();
      if (held) section.querySelector<HTMLElement>("input")?.focus();
      render();
    });
  };
  const draw = () => {
    const v = view!;
    const at = section.contains(document.activeElement) ? document.activeElement : null;
    const box = h("input", { type: "checkbox", name: "anonymous_usage" });
    box.checked = v.on;
    box.addEventListener("change", () => {
      const on = box.checked;
      choose(on);
      box.disabled = true;
    });
    const show = button("Show what was sent", () => void call("usage_sent_show").catch((e) => {
      said = (e as { message?: string }).message ?? "Yoke couldn't show the file.";
      draw();
    }), "btn");
    section.replaceChildren(
      h("h2", {}, "Anonymous usage"),
      h("label", { class: "check" }, box, "Share anonymous usage with the Yoke team"),
      h("p", { class: "help" }, `${USAGE_SENT} ${USAGE_NEVER}`),
      h("p", { class: "help" }, "It goes to yoke.is about every hour while Yoke runs, and yoke.is passes it to PostHog (posthog.com) without your network address. Nothing is counted, and no send starts, while everything is stopped. Turning this off deletes whatever hasn't been sent, and sharing again starts with a new id. What is already on its way can't be called back, PostHog keeps what it already has, and this Mac keeps the record of what was sent, with the old id in it."),
      ...(v.sent ? [h("div", { class: "row" }, show)] : []),
      ...(said ? [h("p", { class: "notice", role: "status" }, said)] : []),
      ...(failed === null ? [] : [h("div", { class: "row" }, button("Try again", () => choose(failed!), "btn"))]),
    );
    // What had the keyboard was replaced: its new copy gets it, or the switch where there is none.
    if (at) ([...section.querySelectorAll("button")].find((b) => at.matches("button") && b.textContent === at.textContent) ?? box).focus();
  };
  draw();
  redraw = (now) => {
    said = now;
    failed = null;
    draw();
  };
  // Something may have been sent since the window last asked.
  void call<UsageView>("usage_view").then((v) => {
    view = v;
    draw();
  }).catch(() => {});
  return section;
}

/** The same section in a dialog, for a window with no Settings: one that joined someone else's project. */
export function openUsage(): void {
  const section = usageSection();
  if (!section || document.querySelector("dialog.usage-dialog")) return;
  const close = () => {
    release(false);
    if (dialog.open) dialog.close();
    dialog.remove();
    // Looked for now: a redraw while this was open replaced the row it was opened from.
    document.querySelector<HTMLElement>(".account button.account-row, .account .account-more")?.focus();
  };
  const dialog = h("dialog", { class: "usage-dialog", "aria-label": "Anonymous usage" }, closeX(close), section);
  const release = modal(dialog, { escape: close });
  dialog.addEventListener("cancel", (e) => { e.preventDefault(); close(); });
  document.body.append(dialog);
  dialog.showModal();
  section.querySelector("input")?.focus();
}

/** For tests. */
export function resetUsage(): void {
  clearInterval(timer);
  clearInterval(looking);
  timer = undefined;
  readFor = 0;
  window.removeEventListener("focus", inUse);
  onCalled(null);
  onUsed(null);
  onFailed(null);
  view = null;
  page = null;
  telling = seen = told = saving = closed = drawn = false;
  was = null;
  problem = null;
  built = null;
  redraw = null;
}
