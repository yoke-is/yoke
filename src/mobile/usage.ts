// Anonymous usage on the phone: the note that asks once, the switch in Settings, and telling the app
// core what only the page sees: which tab was shown, and that voice was used. The core decides whether anything is counted (src-tauri-ios/src/usage.rs).

import { button, h } from "../dom";
import type { Tab } from "./shellLogic";

export interface UsageView { available: boolean; on: boolean; ask: boolean; sent: boolean; /** Off couldn't be saved yet. */ unsaved?: boolean }
export interface UsageRecord { lines: string[]; more: boolean }

export interface UsageDeps {
  view(): Promise<UsageView>;
  /** The note was in sight this much longer; whether that is long enough by now. */
  noted(seconds: number): Promise<boolean>;
  set(on: boolean): Promise<unknown>;
  opened(signedIn: boolean | null): Promise<unknown>;
  count(feature: Tab | "voice_used"): Promise<unknown>;
  sent(): Promise<UsageRecord>;
  /** Whether someone is signed in; null while that isn't known. */
  signedIn(): boolean | null;
  /** Something outside the page is over it, such as the sign-in sheet. */
  covered(): boolean;
  /** The demo is open: it asks the core for nothing. */
  away(): boolean;
  render(): void;
}

const STOPPED = "Saved. Yoke stopped, and deleted everything not sent yet.";

/** How often to look whether the note is in sight. */
const LOOK_MS = 1000;
/** How long it is before the core is told again. iOS may end the app at any time: this much is lost. */
const TELL_SECONDS = 10;

const SENT = "Yoke sends how often you use its tabs, chat, voice, pairing, signing in and out, and Stop. It also sends whether this phone is paired and signed in, when Yoke is installed and opened, your Yoke and iOS versions and your phone's chip. It goes with a random id for this install.";
const NEVER = "It never sends what you write or say, names, files, tasks, project names, links or your account.";
const WHERE = "It goes to yoke.is when you open Yoke or turn this on, and yoke.is passes it to PostHog (posthog.com) without your network address. Turning this off deletes whatever hasn't been sent, and sharing again starts with a new id. What is already on its way can't be called back, PostHog keeps what it already has, and this phone keeps the record of what was sent, with the old id in it.";

export function createUsage(deps: UsageDeps) {
  let view: UsageView | null = null;
  /** The core knows the note is up; until then it counts nothing, so nothing is reported. */
  let seen = false;
  let telling = false;
  /** Seconds the note was in sight that the core hasn't been told. */
  let untold = 0;
  let looking: ReturnType<typeof setInterval> | undefined;
  let shown: Tab | null = null;
  let counted: Tab | null = null;
  /** The app was opened, or came back, and the core hasn't been told. */
  let opening = false;
  let saving = false;
  /** The choice that couldn't be saved, and why. */
  let failed: { on: boolean; why: string } | null = null;
  let said = "";
  /** The note is up: it stays with a failed save, which answers it for this run only. */
  let up = false;
  const note = h("section", { class: "usage-note", "aria-label": "Anonymous usage" });
  const section = h("div", { class: "settings usage-settings" });

  function draw() {
    const v = view;
    if (!v?.available) return;
    up = v.ask || (up && failed !== null);
    const choice = (label: string, press: () => void) => {
      const b = button(label, press, "action");
      b.toggleAttribute("disabled", saving);
      return b;
    };
    note.replaceChildren(
      h("p", {}, h("strong", {}, "Yoke shares anonymous usage."), " It shows the Yoke team what helps and what to fix."),
      h("p", {}, SENT),
      h("p", {}, `${NEVER} You can change this in Settings under Anonymous usage.`),
      ...(failed ? [h("p", { class: "error", role: "alert" }, failed.why)] : []),
      h(
        "div",
        { class: "usage-answers" },
        // After a save that failed, "OK" could mean either choice.
        ...(failed
          ? [choice("Close", close), choice("Try again", retry)]
          : [choice("Turn off", () => void set(false)), choice("OK", () => void set(true))]),
      ),
    );
    const box = h("input", { type: "checkbox", name: "anonymous_usage" });
    box.checked = v.on;
    box.disabled = saving;
    box.addEventListener("change", () => void set(box.checked));
    section.replaceChildren(
      h("h2", {}, "Anonymous usage"),
      h("label", { class: "usage-switch" }, box, "Share anonymous usage with the Yoke team"),
      ...(failed ? [h("p", { class: "error", role: "alert" }, failed.why), choice("Try again", retry)] : []),
      ...(said ? [h("p", { role: "status" }, said)] : []),
      h("p", { class: "hint" }, `${SENT} ${NEVER}`),
      h("p", { class: "hint" }, WHERE),
      ...(v.sent ? [button("Show what was sent", () => void showSent(), "action")] : []),
    );
  }

  function close() {
    // An OK is asked again later, with both answers. Settings goes on saying that an off couldn't be saved.
    if (failed?.on) {
      failed = null;
      draw();
    }
    up = false;
    deps.render();
  }

  const retry = () => failed && void set(failed.on);

  async function read() {
    // Keep what was read last when the core doesn't answer.
    view = (await deps.view().catch(() => null)) ?? view;
    // The core tried again, and saved it.
    const settled = failed?.on === false && view?.unsaved === false;
    if (settled) {
      failed = null;
      said = STOPPED;
    }
    draw();
    if (settled) deps.render();
  }

  async function set(on: boolean) {
    if (saving) return;
    saving = true;
    // Gone while it saves, so the same reason again is read out again.
    failed = null;
    said = "";
    const wasUp = up;
    draw();
    try {
      await deps.set(on);
      said = on ? "Saved. Yoke shares anonymous usage from now on." : STOPPED;
      opening = on;
    } catch (e) {
      failed = { on, why: typeof e === "string" ? e : "That couldn't be saved. Try again." };
    }
    saving = false;
    up = wasUp;
    await read();
    tell();
    deps.render();
  }

  const counting = () => !!view?.available && view.on && (!view.ask || seen);

  /** Tells the core what it hasn't been told: that the app was opened, and which tab is shown. */
  function tell() {
    if (deps.away() || !view?.available || (view.ask && !seen)) return;
    if (opening && counting()) {
      opening = false;
      void deps.opened(deps.signedIn()).catch(() => {});
    }
    if (shown === counted) return;
    // Also while sharing is off, so turning it on doesn't count a tab shown before.
    counted = shown;
    if (shown && view.on) void deps.count(shown).catch(() => {});
  }

  /** Whether all of the note can be read now. */
  function inSight(): boolean {
    if (!note.isConnected || deps.covered() || document.visibilityState !== "visible" || document.querySelector("dialog[open]")) return false;
    const { top, bottom } = note.getBoundingClientRect();
    return top >= 0 && bottom <= window.innerHeight;
  }

  function look() {
    if (!view?.ask) return clearInterval(looking);
    if (!inSight()) return;
    untold += LOOK_MS / 1000;
    if (telling || (seen && untold < TELL_SECONDS)) return;
    telling = true;
    const seconds = untold;
    // One that fails is told again at the next look.
    void deps.noted(seconds).then((enough) => {
      untold -= seconds;
      if (enough) clearInterval(looking);
      if (seen) return;
      seen = opening = true;
      tell();
    }, () => {}).finally(() => (telling = false));
  }

  async function showSent() {
    let record: UsageRecord;
    try {
      record = await deps.sent();
    } catch (e) {
      said = typeof e === "string" ? e : "Yoke couldn't read what was sent. Try again.";
      return draw();
    }
    if (document.querySelector("dialog.usage-record")) return;
    const dialog = h(
      "dialog",
      { class: "usage-record", "aria-label": "What was sent" },
      h("div", { class: "head-row" }, h("h2", {}, "What was sent"), button("Done", () => dialog.close(), "action")),
      h("p", { class: "hint" }, `Newest first. The line above each batch says whether yoke.is took it.${record.more ? ` Only the newest ${record.lines.length} lines are shown.` : ""}`),
      h("ul", {}, ...record.lines.map((line) => h("li", {}, line))),
    );
    dialog.addEventListener("close", () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
  }

  return {
    async start() {
      await read();
      if (!view?.available) return;
      if (view.ask) looking = setInterval(look, LOOK_MS);
      tell();
      deps.render();
    },
    /** The app was opened, or came back to the screen. */
    opened() {
      // Leaving the demo says it again.
      if (deps.away()) return;
      opening = true;
      tell();
      // Something may have been sent since.
      if (view?.available) void read();
    },
    /** A tab is on screen. Called by every draw; each is counted once until another is shown. */
    shown(tab: Tab) {
      shown = tab;
      tell();
    },
    /** The person used Push to Talk or Speak. */
    voiceUsed() {
      if (counting()) void deps.count("voice_used").catch(() => {});
    },
    /** What goes on the page: the note until it is answered, and Settings' section. */
    parts: () => (view?.available ? { note: up ? note : null, section } : {}),
    stop: () => clearInterval(looking),
  };
}
