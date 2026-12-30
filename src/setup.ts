import { projectStorage } from "./components/projectStorage";
/** Host setup: the first-launch checklist that gets a fresh Mac ready to host. */
import { open } from "@tauri-apps/plugin-dialog";
import { call, loadProjects, makingProject, render, select, state } from "./app";
import { button, h } from "./dom";
import { isRemoteAgent, type Project, type UiError } from "./logic";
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
    error = issue;
    render();
    return;
  }
  const request = storage?.value();
  const folder = await open({ directory: true, multiple: false });
  if (typeof folder !== "string" || !state.setup || working || all) return;
  // One was added while the folder window was open.
  if (ownProject()) return render();
  working = "open";
  error = null;
  render();
  try {
    const p = await makingProject(() => call<Project>("setup_open", { folder, storage: request }));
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

export function setupView(): HTMLElement {
  const ready = steps.length > 0 && steps.every((s) => s.done);
  const busy = working !== null || all;
  const own = ready ? ownProject() : undefined;
  const making = ready && !own;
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
  return h(
    "div",
    { class: "add-form setup" },
    h("h2", {}, "Set up this Mac"),
    h("p", { class: "note" }, "Yoke runs your swarms with Claude Code and local tools. It installs what's missing into ~/.local/bin and its own ~/.yoke folder; no Homebrew or admin rights needed."),
    steps.length === 0 && !checkError ? h("p", { class: "note" }, "Checking this Mac…") : h("ul", { class: "setup-steps" }, ...steps.map(row)),
    signingIn && !steps.find((s) => s.id === "sign_in")?.done
      ? h("p", { class: "note" }, "Sign in in the Terminal window, then come back. ", button("Check again", () => void refreshSetup(), "link"))
      : null,
    checkError ? h("p", { class: "error" }, `Couldn't check the steps: ${checkError} `, button("Check again", () => void refreshSetup(), "link")) : null,
    making ? storage?.element : null,
    // Why a folder didn't open is moot once there is a project.
    error && !own ? h("p", { class: "error" }, error) : null,
    own ? h("p", { class: "note" }, `You already have a project, ${own.name}. You can rename it, or add more, in the Projects menu.`) : null,
    making ? h("p", { class: "note" }, "Opening a folder tells Claude to trust it: its agents can read, edit and run what's in it, including its own Claude settings. Open only a folder you trust.") : null,
    h(
      "div",
      { class: "actions" },
      ready ? null : disable(button(all ? "Installing…" : "Install what's missing", () => void installAll(), "btn"), busy || steps.length === 0),
      own ? disable(button(`Open ${own.name}`, () => openOwn(own), "btn"), busy) : null,
      // Not before the projects are read: there may be one already.
      making ? disable(button(working === "open" ? "Opening…" : "Choose a folder and open its lead agent…", () => void openSous(), "btn"), busy || !state.loaded) : null,
      // Opening can't be stopped, so it can't be left halfway either.
      disable(button("Skip", () => (leave(), render()), "link"), working === "open"),
    ),
  );
}
