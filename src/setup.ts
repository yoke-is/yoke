import { projectStorage } from "./components/projectStorage";
import { setupAutonomy } from "./components/setupAutonomy";
/** Host setup: the first-launch screen that gets a fresh Mac ready to host. */
import { open } from "@tauri-apps/plugin-dialog";
import { call, loadProjects, render, select, showNotice, state } from "./app";
import { button, h } from "./dom";
import type { Project, UiError } from "./logic";

/** `unchecked`: Yoke couldn't tell whether it is done. */
export type Step = { id: string; done: boolean; unchecked?: boolean; detail: string };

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
/** What went wrong and what to do about it, with the tool's own words for Details. */
let error: { say: string; why?: string } | null = null;
/** Why the steps couldn't be checked, if they couldn't. */
let checkError: string | null = null;
let signingIn = false;
let storage: ReturnType<typeof projectStorage> | undefined;
/** How much agents may do without asking, unless this Mac's level was already chosen. */
let autonomy: Awaited<ReturnType<typeof setupAutonomy>> = null;
/** Whether Details is open: each redraw makes it anew. */
let details = false;

/** Set while a host that chose to host hasn't finished or skipped setup: a later launch resumes it. */
export const SETUP_PENDING = "yoke.setupPending";
const PENDING = SETUP_PENDING;

/** After choosing to host: the setup screen, with a folder to open even when every tool is there.
 *  Pending until a folder is opened or setup is skipped, so a later launch resumes it. */
export async function startSetup() {
  localStorage.setItem(PENDING, "1");
  steps = [];
  error = checkError = null;
  autonomy = null;
  state.setup = true;
  render();
  await refreshSetup();
  const ask = await setupAutonomy();
  if (!state.setup) return;
  autonomy = ask;
  render();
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
  autonomy = null;
  details = false;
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
    error = {
      say: id === "sign_in"
        ? "Yoke couldn't open the sign-in to Claude. Try again. If it stops again, open Details to see why."
        : "Setup stopped before it finished. Try again. If it stops again, open Details to see why and what it needs.",
      why: `${LABELS[id]?.[0] ?? id}: ${(e as UiError).message}`,
    };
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

async function openSous() {
  if (working || all) return;
  const issue = storage?.error();
  if (issue) {
    error = { say: issue };
    // The field it asks for is in there.
    details = true;
    render();
    return;
  }
  const request = storage?.value();
  const answer = autonomy;
  const folder = await open({ directory: true, multiple: false });
  if (typeof folder !== "string" || !state.setup || working || all) return;
  working = "open";
  error = null;
  render();
  try {
    const p = await call<Project>("setup_open", { folder, storage: request });
    // Skip while the project was opening drops the answer with the rest.
    const unsaved = await answer?.save(() => autonomy === answer).then(() => null, (e) => (e as UiError).message);
    leave();
    await loadProjects();
    select(p.id);
    if (unsaved) showNotice(`Yoke didn't save how much your agents may do without asking, so the setting stays as it was. Change it in Settings, under Autonomy. (${unsaved})`);
  } catch (e) {
    error = { say: `Yoke couldn't open that folder. ${(e as UiError).message}` };
  } finally {
    working = null;
    render();
  }
}

function disable(b: HTMLButtonElement, off: boolean) {
  b.disabled = off;
  return b;
}

const signInUnchecked = () => steps.some((s) => s.id === "sign_in" && s.unchecked);

/** The one sentence and the one main button for where setup has got to. */
function next(ready: boolean, busy: boolean): [sentence: string, act: HTMLButtonElement] {
  const main = (label: string, act: () => void, off = busy) => disable(button(label, act, "btn primary"), off);
  if (checkError) return ["Yoke couldn't check what this Mac still needs.", main("Check again", () => void refreshSetup())];
  if (!steps.length) return ["Checking this Mac…", main("Set up this Mac", () => void installAll(), true)];
  if (ready) return [signInUnchecked() ? "Yoke couldn't check whether you're signed in to Claude. If you are, choose the folder for your first project." : "This Mac is ready. Choose the folder for your first project.", main(working === "open" ? "Opening…" : "Choose a folder and open its lead agent…", () => void openSous())];
  if (steps.every((s) => s.done || s.id === "sign_in")) return ["Almost there: sign in to Claude.", main("Sign in to Claude", () => void run("sign_in"))];
  return ["Yoke adds everything its agents need to this Mac, with nothing for you to choose.", main(busy ? "Setting up…" : error ? "Try again" : "Set up this Mac", () => void installAll())];
}

export function setupView(): HTMLElement {
  // A sign-in Yoke couldn't check doesn't hold up someone who is signed in.
  const ready = steps.length > 0 && steps.every((s) => s.done || s.unchecked);
  const busy = working !== null || all;
  if (ready) (storage ??= projectStorage()).element.disabled = busy;
  if (autonomy) autonomy.element.disabled = busy;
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
  const [sentence, act] = next(ready, busy);
  const done = steps.filter((s) => s.done).length;
  const count = `${done} of ${steps.length} steps done`;
  // An error that says to open Details needs one by that name.
  const fold = h(
    "details",
    details ? { open: "" } : {},
    h("summary", {}, ready && !error?.why && !checkError ? "I'm technical, let me decide" : "Details"),
    h("p", { class: "note" }, "Yoke runs your swarms with Claude Code and local tools. It installs what's missing into ~/.local/bin; no Homebrew or admin rights needed."),
    h("ul", { class: "setup-steps" }, ...steps.map(row)),
    error?.why ? h("p", { class: "error" }, error.why) : null,
    checkError ? h("p", { class: "error" }, checkError) : null,
    ready ? storage?.element : null,
  );
  fold.addEventListener("toggle", () => (details = fold.open));
  return h(
    "div",
    { class: "add-form setup" },
    h("h2", {}, "Set up this Mac"),
    h("p", { class: "setup-say" }, sentence),
    steps.length && !ready
      ? h("div", { class: "setup-progress" }, h("progress", { value: `${done}`, max: `${steps.length}`, "aria-label": "Setup" }), h("span", { class: "note" }, count))
      : null,
    signingIn && !signInUnchecked() && !steps.find((s) => s.id === "sign_in")?.done
      ? h("p", { class: "note" }, "Sign in in the Terminal window, then come back. ", button("Check again", () => void refreshSetup(), "link"))
      : null,
    ready ? autonomy?.element : null,
    error ? h("p", { class: "error" }, error.say) : null,
    ready ? h("p", { class: "note" }, "Opening a folder tells Claude to trust it: its agents can read, edit and run what's in it, including its own Claude settings. Open only a folder you trust.") : null,
    h("div", { class: "actions" }, act, ...(ready && signInUnchecked() && !busy ? [button("Check again", () => void refreshSetup(), "link"), button("Sign in to Claude", () => void run("sign_in"), "link")] : []), button("Skip", () => (leave(), render()), "link")),
    steps.length || checkError ? fold : null,
  );
}
