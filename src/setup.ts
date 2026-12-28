import { Check } from "lucide";
import { firstRun } from "./components/firstRun";
import { icon } from "./components/icons";
import { projectStorage } from "./components/projectStorage";
/** Host setup: the first-launch checklist that gets a fresh Mac ready to host. */
import { open } from "@tauri-apps/plugin-dialog";
import { call, loadProjects, render, select, state } from "./app";
import { button, focusKeyed, h } from "./dom";
import type { Project, UiError } from "./logic";

export type Step = { id: string; done: boolean; detail: string };

/** The parts a swarm needs, in the order shown: its plain name, the tool it is, what it does for
 *  the person, and the button that adds it. */
type Part = { name: string; tool: string; why: string; act: string };
const PARTS: Record<string, Part> = {
  claude: { name: "Your agents", tool: "Claude Code", why: "The ones who do the work: they read, write and run things in your folder.", act: "Install" },
  kitchen: { name: "The engine", tool: "Swarm engine", why: "Starts your agents, and lets many of them work at once.", act: "Install" },
  bd: { name: "The task list", tool: "bd (beads)", why: "One list your agents share, so each knows what to do next.", act: "Install" },
  tmux: { name: "A place to work", tool: "tmux", why: "Keeps each agent running in the background, out of your way.", act: "Use Yoke's" },
  sign_in: { name: "Your Claude account", tool: "Sign in to Claude", why: "Lets your agents work, under your own Claude account.", act: "Sign in…" },
};
const SHOWN = Object.keys(PARTS);

let steps: Step[] = [];
let working: string | null = null;
let error: string | null = null;
/** Why the steps couldn't be checked, if they couldn't. */
let checkError: string | null = null;
let signingIn = false;
let storage: ReturnType<typeof projectStorage> | undefined;

/** Set while a host that chose to host hasn't finished or skipped setup: a later launch resumes it. */
export const SETUP_PENDING = "yoke.setupPending";
const PENDING = SETUP_PENDING;

/** After choosing to host: the checklist, with a folder to open even when every tool is there.
 *  Pending until a folder is opened or setup is skipped, so a later launch resumes it. */
export async function startSetup() {
  localStorage.setItem(PENDING, "1");
  steps = [];
  error = checkError = null;
  state.setup = true;
  render();
  await refreshSetup();
}

/** At launch, a setup left unfinished comes back. */
export async function resumeSetup() {
  if (localStorage.getItem(PENDING)) await startSetup();
}

/** The check itself failed, so whether this is done isn't known. */
const unchecked = (s: Step) => s.detail.startsWith("couldn't check");
let logged = "";

export async function refreshSetup(): Promise<boolean> {
  try {
    steps = await call<Step[]>("setup_status");
    checkError = null;
    // The screen says it in plain words; the reason goes in the log, once for each new one.
    const why = steps.filter(unchecked).map((s) => `${s.id}: ${s.detail}`).join("; ");
    if (why && why !== logged) void call("log_ui", { line: `setup ${why}` }).catch(() => {});
    logged = why;
    return true;
  } catch (e) {
    checkError = (e as UiError).message;
    return false;
  } finally {
    render();
  }
}

function leave() {
  storage = undefined;
  localStorage.removeItem(PENDING);
  state.setup = false;
}

async function run(id: string) {
  if (working) return;
  const pressed = (document.activeElement as HTMLElement | null)?.dataset.focusKey === `setup-${id}`;
  working = id;
  error = null;
  render();
  try {
    await call("setup_install", { step: id });
    if (id === "sign_in") signingIn = true;
  } catch (e) {
    error = `${PARTS[id]?.tool ?? id}: ${(e as UiError).message}`;
  } finally {
    // Still busy until the row shows the result, so it can't be started twice.
    await refreshSetup();
    working = null;
    render();
    // The keyboard goes back to its button, or on to the main one when the part is done.
    const next = document.querySelector<HTMLElement>(`[data-focus-key=setup-${id}]`) ?? document.querySelector<HTMLElement>("[data-focus-key=setup-next]");
    if (pressed && document.activeElement === document.body) next?.focus({ preventScroll: true });
  }
}

/** Install every missing tool in order, stopping at the first failure; sign-in stays the host's. */
export async function installAll() {
  if (working || all) return;
  all = true;
  try {
    for (const s of steps.filter((s) => !s.done && s.id !== "sign_in")) {
      await run(s.id);
      if (error) return;
    }
  } finally {
    all = false;
    render();
  }
}
let all = false;

async function openSous() {
  if (working || all) return;
  const issue = storage?.error();
  if (issue) {
    error = issue;
    render();
    return;
  }
  const request = storage?.value();
  const folder = await open({ directory: true, multiple: false });
  if (typeof folder !== "string" || !state.setup || working || all) return;
  working = "open";
  error = null;
  render();
  try {
    const p = await call<Project>("setup_open", { folder, storage: request });
    leave();
    await loadProjects();
    select(p.id);
  } catch (e) {
    error = `Opening the swarm: ${(e as UiError).message}`;
  } finally {
    working = null;
    render();
  }
}

function disable(b: HTMLButtonElement, off: boolean) {
  b.disabled = off;
  return b;
}

const COUNT = ["None", "One", "Two", "Three", "Four", "Five"];

/** How many parts there are, and how many this Mac has already. */
function tally(): string {
  const done = steps.filter((s) => s.done).length;
  const parts = `${COUNT[steps.length] ?? steps.length} parts, each with one job.`;
  if (!done) return parts;
  return `${parts} ${done === steps.length ? "All of them are ready." : `${COUNT[done] ?? done} ${done === 1 ? "is" : "are"} already on this Mac.`}`;
}

/** One part: whether it is ready, what it is and what it is for, and the button that adds it. */
function partRow(s: Step, busy: boolean): HTMLElement {
  const { name, tool, why, act } = PARTS[s.id] ?? { name: s.id, tool: "", why: "", act: "Do it" };
  const now = working === s.id;
  const add = () => {
    const b = focusKeyed(button(act, () => void run(s.id), "link"), `setup-${s.id}`);
    // Two buttons say Install: a screen reader hears of what.
    if (s.id !== "sign_in") b.setAttribute("aria-label", `${act} ${tool}`);
    return b;
  };
  return h(
    "li",
    { class: s.done ? "done" : "" },
    h("span", { class: "first-run-mark", "aria-hidden": "true" }, s.done ? icon(Check, 14) : now ? "…" : null),
    h("div", {}, h("h2", {}, name), h("span", { class: "note" }, tool), h("p", {}, why),
      !s.done && unchecked(s) ? h("p", { class: "error" }, "Yoke couldn't check whether you're signed in. Sign in, or come back to this window to check again.") : null),
    s.done ? h("span", { class: "note", title: s.detail }, "Ready") : now ? h("span", { class: "note" }, "Working…") : busy ? null : add(),
  );
}

export function setupView(): HTMLElement {
  const ready = steps.length > 0 && steps.every((s) => s.done);
  const busy = working !== null || all;
  if (ready) (storage ??= projectStorage()).element.disabled = busy;
  const main = (label: string, act: () => void, off: boolean) => focusKeyed(disable(button(label, act, "btn first-run-main"), off), "setup-next");
  const at = (s: Step) => (SHOWN.includes(s.id) ? SHOWN.indexOf(s.id) : SHOWN.length);
  const shown = [...steps].sort((a, b) => at(a) - at(b));
  return firstRun("setup", [
    h("h1", {}, "What your swarm needs"),
    steps.length ? h("p", { class: "first-run-say" }, tally()) : checkError ? null : h("p", { class: "first-run-say", role: "status" }, "Checking this Mac…"),
    steps.length ? h("ul", { class: "first-run-parts" }, ...shown.map((s) => partRow(s, busy))) : null,
    signingIn && !steps.find((s) => s.id === "sign_in")?.done
      ? h("p", { class: "note" }, "Sign in in the Terminal window, then come back. ", focusKeyed(button("Check again", () => void refreshSetup(), "link"), "setup-check", "setup-next"))
      : null,
    checkError ? h("p", { class: "error" }, `Couldn't check the steps: ${checkError} `, focusKeyed(button("Check again", () => void refreshSetup(), "link"), "setup-recheck", "setup-next")) : null,
    ready ? h("div", { class: "add-form" }, storage?.element) : null,
    error ? h("p", { class: "error" }, error) : null,
    ready ? h("p", { class: "note" }, "Opening a folder tells Claude to trust it: its agents can read, edit and run what's in it, including its own Claude settings. Open only a folder you trust.") : null,
    h(
      "div",
      { class: "actions" },
      ready ? main(working === "open" ? "Opening…" : "Choose a folder and open its lead agent…", () => void openSous(), busy)
        : main(all ? "Installing…" : "Install what's missing", () => void installAll(), busy || steps.length === 0),
      focusKeyed(button("Skip", () => (leave(), render()), "link"), "setup-skip"),
    ),
    ready ? null : h("p", { class: "note" }, "No Homebrew or admin rights needed."),
  ], all || (working && working !== "sign_in" && working !== "open") ? "While it installs" : "How people and agents swarm together", ["handbook"]);
}
