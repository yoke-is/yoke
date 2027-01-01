import { Check } from "lucide";
import { firstRun } from "./components/firstRun";
import { icon } from "./components/icons";
import { projectStorage } from "./components/projectStorage";
/** Host setup: the first-launch checklist that gets a fresh Mac ready to host. */
import { open } from "@tauri-apps/plugin-dialog";
import { CONNECT_SUBSCRIPTION } from "./addAgent";
import { call, loadProjects, makingProject, render, select, setMode, state } from "./app";
import { noteLatest } from "./components/team";
import { button, focusKeyed, h } from "./dom";
import { isRemoteAgent, withoutAgents, type Project, type UiError } from "./logic";
import { isGuestIn } from "./role";

export type Step = { id: string; done: boolean; detail: string };

/** The parts a swarm needs, in the order shown: its plain name, the tool it is, what it does for
 *  the person, and the button that adds it. */
type Part = { name: string; tool: string; why: string; act: string };
const PARTS: Record<string, Part> = {
  claude: { name: "Your agents", tool: "Claude Code", why: "The ones who do the work: they read, write and run things in your folder.", act: "Install" },
  kitchen: { name: "The engine", tool: "Swarm engine", why: "Starts your agents, and lets many of them work at once.", act: "Install" },
  bd: { name: "The task list", tool: "bd (beads)", why: "One list your agents share, so each knows what to do next.", act: "Install" },
  tmux: { name: "A place to work", tool: "tmux", why: "Keeps each agent running in the background, out of your way.", act: "Use Yoke's" },
  sign_in: { name: "Your Claude Code subscription", tool: "Sign in to Claude", why: "Lets your agents work, under your own sign-in.", act: "Sign in…" },
};
const SHOWN = Object.keys(PARTS);

/** Whether a tool agents run in is missing. */
export const needsAgentTools = (steps: Step[]) => steps.some((s) => !s.done && ["kitchen", "claude", "tmux"].includes(s.id));

let steps: Step[] = [];
let working: string | null = null;
let error: string | null = null;
/** Why a folder didn't open. */
let openError: string | null = null;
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
  error = openError = checkError = null;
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

/** Leave the agents for later: none start. */
function skip() {
  leave();
  render();
}

function makeProject() {
  leave();
  setMode({ kind: "add", withoutAgents: true });
}

/** Start `p`'s agents: it was made without any. */
async function startAgents(p: Project) {
  if (working || all) return;
  working = p.id;
  error = null;
  render();
  try {
    await call("give_own_team", { id: p.id });
    // Its chat may be on screen already: the start shows there with its Undo.
    void noteLatest(p.id);
    // Skip may have closed setup meanwhile; it then stays closed, and what they opened stays open.
    if (state.setup) {
      leave();
      select(p.id);
    }
    await loadProjects();
  } catch (e) {
    error = `Starting agents in ${p.name}: ${(e as UiError).message}`;
    if (!state.setup) state.notice = error;
  } finally {
    working = null;
    render();
  }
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

/** This person's own project, if there is one already: added over setup, saved before Yoke quit, or
 *  found from a swarm running here. Setup opens it, so it never makes a second. */
function ownProject(): Project | undefined {
  const own = state.projects.filter((p) => !isRemoteAgent(p) && !isGuestIn(p.id));
  return own.find((p) => p.id === state.selected) ?? own[0];
}

function openOwn(p: Project) {
  leave();
  select(p.id);
}

async function openSous() {
  if (working || all) return;
  const issue = storage?.error();
  if (issue) {
    openError = issue;
    render();
    return;
  }
  const request = storage?.value();
  const folder = await open({ directory: true, multiple: false });
  if (typeof folder !== "string" || !state.setup || working || all) return;
  // One was added while the folder window was open.
  if (ownProject()) return render();
  working = "open";
  error = openError = null;
  render();
  try {
    const p = await makingProject(() => call<Project>("setup_open", { folder, storage: request }));
    leave();
    await loadProjects();
    select(p.id);
  } catch (e) {
    openError = `Opening the swarm: ${(e as UiError).message}`;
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
    h("div", {}, h("h3", {}, name), h("span", { class: "note" }, tool), h("p", {}, why),
      !s.done && unchecked(s) ? h("p", { class: "error" }, "Yoke couldn't check whether you're signed in. Sign in, or come back to this window to check again.") : null),
    s.done ? h("span", { class: "note", title: s.detail }, "Ready") : now ? h("span", { class: "note" }, "Working…") : busy ? null : add(),
  );
}

export function setupView(): HTMLElement {
  const ready = steps.length > 0 && steps.every((s) => s.done);
  const busy = working !== null || all;
  const mine = ownProject();
  const making = ready && !mine;
  const waiting = state.projects.filter(withoutAgents);
  if (making) (storage ??= projectStorage()).element.disabled = busy;
  const at = (s: Step) => (SHOWN.includes(s.id) ? SHOWN.indexOf(s.id) : SHOWN.length);
  const shown = [...steps].sort((a, b) => at(a) - at(b));
  // The last row's first button is what finishing setup takes; the keyboard goes there.
  const last = (label: string, act: () => void, off = false) => focusKeyed(disable(button(label, act, "btn"), busy || off), "setup-next");
  return firstRun("setup", [
    ...(mine ? [h("h1", {}, "Bring your own agents")] : [
      h("h1", {}, "Start a project"),
      h("p", { class: "first-run-say" }, "Make one now and invite people: someone you invite as an Admin can bring their agents."),
      h("div", { class: "actions" }, focusKeyed(disable(button("Make a project without agents", makeProject, "btn first-run-main"), busy || !state.loaded), "setup-make", "setup-next")),
      h("h2", { class: "first-run-agents" }, "Bring your own agents (optional)"),
    ]),
    h("p", { class: "note" }, "Agents are AI helpers that do a project's tasks. Yours run on this Mac:"),
    h("ul", { class: "first-run-kinds" },
      h("li", {}, h("b", {}, "Claude Code"), " leads each project's agents, so it's set up first, below."),
      h("li", {}, h("b", {}, "Codex"), " joins after that: in the project's Agents panel, press ", h("b", {}, CONNECT_SUBSCRIPTION), "."),
      h("li", {}, h("b", {}, "Grok"), " can't be added yet: for now it works in its own app.")),
    steps.length ? h("p", { class: "first-run-tally" }, tally()) : checkError ? null : h("p", { class: "first-run-tally", role: "status" }, "Checking this Mac…"),
    steps.length ? h("ul", { class: "first-run-parts" }, ...shown.map((s) => partRow(s, busy))) : null,
    signingIn && !steps.find((s) => s.id === "sign_in")?.done
      ? h("p", { class: "note" }, "Sign in in the Terminal window, then come back. ", focusKeyed(button("Check again", () => void refreshSetup(), "link"), "setup-check", "setup-next"))
      : null,
    checkError ? h("p", { class: "error" }, `Couldn't check the steps: ${checkError} `, focusKeyed(button("Check again", () => void refreshSetup(), "link"), "setup-recheck", "setup-next")) : null,
    making ? h("div", { class: "add-form" }, storage?.element) : null,
    // Why a folder didn't open is moot once there is a project.
    error || (openError && !mine) ? h("p", { class: "error" }, error ?? openError) : null,
    mine && ready ? h("p", { class: "note" }, `You already have a project, ${mine.name}. You can rename it, or add more, in the Projects menu.`) : null,
    making ? h("p", { class: "note" }, "Opening a folder tells Claude to trust it: its agents can read, edit and run what's in it, including its own Claude settings. Open only a folder you trust.") : null,
    ready && waiting.length > 0 ? h("p", { class: "note" }, "Starting a project's agents tells Claude to trust its folder: they can read, edit and run what's in it, including its own Claude settings. Start them only where you trust the folder.") : null,
    h(
      "div",
      { class: "actions" },
      ready ? null : last(all ? "Installing…" : "Install what's missing", () => void installAll(), steps.length === 0),
      mine && ready ? last(`Open ${mine.name}`, () => openOwn(mine)) : null,
      ...(ready ? waiting.map((p) => focusKeyed(disable(button(working === p.id ? "Starting…" : `Start agents in ${p.name}`, () => void startAgents(p), "btn"), busy), `setup-start-${p.id}`)) : []),
      // Not before the projects are read: there may be one already.
      making ? last(working === "open" ? "Opening…" : "Choose a folder and open its lead agent…", () => void openSous(), !state.loaded) : null,
      // Opening can't be stopped, so it can't be left halfway either.
      focusKeyed(disable(button("Skip", skip, "link"), working === "open"), "setup-skip"),
    ),
    ready ? null : h("p", { class: "note" }, "No Homebrew or admin rights needed."),
  ], all || (working && working !== "sign_in" && working in PARTS) ? "While it installs" : "How people and agents swarm together", ["handbook"]);
}
