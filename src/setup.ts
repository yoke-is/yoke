import { projectStorage } from "./components/projectStorage";
/** Host setup: the first-launch checklist that gets a fresh Mac ready to host. */
import { addProject, call, render, state } from "./app";
import { firstProject } from "./components/firstProject";
import { button, h } from "./dom";
import { LOCAL, plainSentence, validateNewProject, type UiError } from "./logic";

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
/** Kept across redraws, so what is typed in it stays. */
let first: ReturnType<typeof firstProject> | undefined;

/** Set while a host that chose to host hasn't finished or skipped setup: a later launch resumes it. */
export const SETUP_PENDING = "yoke.setupPending";
const PENDING = SETUP_PENDING;

/** After choosing to host: the checklist, with a first project to make even when every tool is there.
 *  Pending until a project is added or setup is skipped, so a later launch resumes it. */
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
  storage = first = undefined;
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

/** Say what is wrong in the form, if anything is: whether that stops the add. */
function stopFor(issue: string | null | undefined): boolean {
  if (error || issue) {
    error = issue ?? null;
    render();
  }
  return !!issue;
}

/** Add the first project the way Add project does: in `folder`, or in a new one when it is empty. */
async function addFirst(name: string, folder: string) {
  if (working || all || !first) return;
  const form = { name, folder, host: LOCAL, kitchen: "", storage: storage?.value() };
  if (stopFor(validateNewProject(form)[0] ?? storage?.error())) return;
  working = "open";
  render();
  const { element } = first;
  const err = await addProject(form, () => element.isConnected);
  working = null;
  if (!err) return leave(); // The project's own load draws it.
  error = plainSentence(call, err, { from: "this Mac", failed: "Yoke couldn't set it up." });
  render();
}

function disable(b: HTMLButtonElement, off: boolean) {
  b.disabled = off;
  return b;
}

export function setupView(): HTMLElement {
  const ready = steps.length > 0 && steps.every((s) => s.done);
  const busy = working !== null || all;
  if (ready) {
    (storage ??= projectStorage()).element.disabled = busy;
    (first ??= firstProject((name, folder) => void addFirst(name, folder), () => !stopFor(storage?.error()))).busy(busy, working === "open");
  }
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
    h("p", { class: "note" }, "Yoke runs your swarms with Claude Code and local tools. It installs what's missing into ~/.local/bin; no Homebrew or admin rights needed."),
    steps.length === 0 && !checkError ? h("p", { class: "note" }, "Checking this Mac…") : h("ul", { class: "setup-steps" }, ...steps.map(row)),
    signingIn && !steps.find((s) => s.id === "sign_in")?.done
      ? h("p", { class: "note" }, "Sign in in the Terminal window, then come back. ", button("Check again", () => void refreshSetup(), "link"))
      : null,
    checkError ? h("p", { class: "error" }, `Couldn't check the steps: ${checkError} `, button("Check again", () => void refreshSetup(), "link")) : null,
    ready ? first?.element : null,
    error ? h("p", { class: "error" }, error) : null,
    ready ? storage?.element : null,
    h(
      "div",
      { class: "actions" },
      ready ? null : disable(button(all ? "Installing…" : "Install what's missing", () => void installAll(), "btn"), busy || steps.length === 0),
      button("Skip", () => (leave(), render()), "link"),
    ),
  );
}
