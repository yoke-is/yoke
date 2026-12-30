import { projectStorage } from "./components/projectStorage";
/** Host setup: the first-launch checklist that gets a fresh Mac ready to host. */
import { open } from "@tauri-apps/plugin-dialog";
import { CONNECT_SUBSCRIPTION } from "./addAgent";
import { call, loadProjects, makingProject, render, select, setMode, state } from "./app";
import { noteLatest } from "./components/team";
import { button, h } from "./dom";
import { isRemoteAgent, withoutAgents, type Project, type UiError } from "./logic";
import { isGuestIn } from "./role";

export type Step = { id: string; done: boolean; detail: string };

/** Each step's name and the button that does it. */
const LABELS: Record<string, [string, string]> = {
  kitchen: ["Swarm engine", "Install"],
  bd: ["bd (beads)", "Install"],
  claude: ["Claude Code", "Install"],
  tmux: ["tmux", "Use Yoke's"],
  sign_in: ["Sign in to Claude", "Sign in…"],
};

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

export async function refreshSetup(): Promise<boolean> {
  try {
    steps = await call<Step[]>("setup_status");
    checkError = null;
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
  working = id;
  error = null;
  render();
  try {
    await call("setup_install", { step: id });
    if (id === "sign_in") signingIn = true;
  } catch (e) {
    error = `${LABELS[id]?.[0] ?? id}: ${(e as UiError).message}`;
  } finally {
    // Still busy until the row shows the result, so it can't be started twice.
    await refreshSetup();
    working = null;
    render();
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

export function setupView(): HTMLElement {
  const ready = steps.length > 0 && steps.every((s) => s.done);
  const busy = working !== null || all;
  const mine = ownProject();
  const making = ready && !mine;
  if (making) (storage ??= projectStorage()).element.disabled = busy;
  const row = (s: Step) => {
    const [name, act] = LABELS[s.id] ?? [s.id, "Do it"];
    return h(
      "li",
      { class: s.done ? "done" : "" },
      h("span", { class: "setup-mark" }, s.done ? "✓" : working === s.id ? "…" : "○"),
      h("b", {}, name),
      h("span", { class: "note" }, working === s.id ? "working…" : s.detail),
      s.done || busy ? null : button(act, () => void run(s.id), "link"),
    );
  };
  const waiting = state.projects.filter(withoutAgents);
  return h(
    "div",
    { class: "add-form setup" },
    mine ? null : h("h2", {}, "Start a project"),
    mine ? null : h("p", {}, "You don't need agents to make a project. Make one now and invite people: someone you invite as an Admin can bring their agents."),
    mine ? null : h("div", { class: "actions" }, disable(button("Make a project without agents", makeProject, "btn primary"), busy || !state.loaded)),
    h("h2", { class: "setup-agents" }, mine ? "Bring your own agents" : "Bring your own agents (optional)"),
    h("p", { class: "note" }, "Agents are AI helpers that do a project's tasks. Yours run on this Mac, on your own account:"),
    h(
      "ul",
      { class: "setup-kinds" },
      h("li", {}, h("b", {}, "Claude"), " leads each project's agents, so it's set up first, below."),
      h("li", {}, h("b", {}, "Codex"), ` joins after that, from ${CONNECT_SUBSCRIPTION} in the project.`),
      h("li", {}, h("b", {}, "Grok"), " can't be added yet: for now it works in its own app."),
    ),
    h("p", { class: "note" }, "Yoke installs what's missing into ~/.local/bin and its own ~/.yoke folder; no Homebrew or admin rights needed."),
    steps.length === 0 && !checkError ? h("p", { class: "note" }, "Checking this Mac…") : h("ul", { class: "setup-steps" }, ...steps.map(row)),
    signingIn && !steps.find((s) => s.id === "sign_in")?.done
      ? h("p", { class: "note" }, "Sign in in the Terminal window, then come back. ", button("Check again", () => void refreshSetup(), "link"))
      : null,
    checkError ? h("p", { class: "error" }, `Couldn't check the steps: ${checkError} `, button("Check again", () => void refreshSetup(), "link")) : null,
    making ? storage?.element : null,
    // Why a folder didn't open is moot once there is a project.
    error || (openError && !mine) ? h("p", { class: "error" }, error ?? openError) : null,
    mine && ready ? h("p", { class: "note" }, `You already have a project, ${mine.name}. You can rename it, or add more, in the Projects menu.`) : null,
    making ? h("p", { class: "note" }, "Opening a folder tells Claude to trust it: its agents can read, edit and run what's in it, including its own Claude settings. Open only a folder you trust.") : null,
    ready && waiting.length > 0 ? h("p", { class: "note" }, "Starting a project's agents tells Claude to trust its folder: they can read, edit and run what's in it, including its own Claude settings. Start them only where you trust the folder.") : null,
    h(
      "div",
      { class: "actions" },
      ready ? null : disable(button(all ? "Installing…" : "Install what's missing", () => void installAll(), "btn"), busy || steps.length === 0),
      mine && ready ? disable(button(`Open ${mine.name}`, () => openOwn(mine), "btn"), busy) : null,
      ...(ready ? waiting.map((p) => disable(button(working === p.id ? "Starting…" : `Start agents in ${p.name}`, () => void startAgents(p), "btn"), busy)) : []),
      // Not before the projects are read: there may be one already.
      making ? disable(button(working === "open" ? "Opening…" : "Choose a folder and open its lead agent…", () => void openSous(), "btn"), busy || !state.loaded) : null,
      // Opening can't be stopped, so it can't be left halfway either.
      disable(button("Skip", skip, "link"), working === "open"),
    ),
  );
}
