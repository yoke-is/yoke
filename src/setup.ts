import { projectStorage } from "./components/projectStorage";
/** Host setup: the first-launch screen that gets a fresh Mac ready to host. */
import { addProject, call, render, state } from "./app";
import { firstProject } from "./components/firstProject";
import { button, h } from "./dom";
import { LOCAL, plainSentence, validateNewProject, type UiError } from "./logic";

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
/** Kept across redraws, so what is typed in it stays. */
let first: ReturnType<typeof firstProject> | undefined;
/** Whether Details is open: each redraw makes it anew. */
let details = false;

/** Set while a host that chose to host hasn't finished or skipped setup: a later launch resumes it. */
export const SETUP_PENDING = "yoke.setupPending";
const PENDING = SETUP_PENDING;

/** After choosing to host: the setup screen, with a first project to make even when every tool is there.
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

/** Say what the form still needs, if anything: whether that stops the add. */
function stopFor(problem?: string): boolean {
  const field = storage?.error();
  const say = problem ?? field;
  if (error || say) {
    error = say ? { say } : null;
    // The storage field it asks for is in there.
    if (!problem && field) details = true;
    render();
  }
  return !!say;
}

/** Add the first project the way Add project does: in `folder`, or in a new one when it is empty. */
async function addFirst(name: string, folder: string) {
  if (working || all || !first) return;
  const form = { name, folder, host: LOCAL, kitchen: "", storage: storage?.value() };
  if (stopFor(validateNewProject(form)[0])) return;
  working = "open";
  render();
  const { element } = first;
  const err = await addProject(form, () => element.isConnected);
  working = null;
  if (!err) return leave(); // The project's own load draws it.
  error = { say: plainSentence(call, err, { from: "this Mac", failed: "Yoke couldn't set it up." }) };
  render();
}

function disable(b: HTMLButtonElement, off: boolean) {
  b.disabled = off;
  return b;
}

const signInUnchecked = () => steps.some((s) => s.id === "sign_in" && s.unchecked);

/** The one sentence and the one main button for where setup has got to. The first project's form has its own. */
function next(ready: boolean, busy: boolean): [sentence: string, act: HTMLButtonElement | null] {
  const main = (label: string, act: () => void, off = busy) => disable(button(label, act, "btn primary"), off);
  if (checkError) return ["Yoke couldn't check what this Mac still needs.", main("Check again", () => void refreshSetup())];
  if (!steps.length) return ["Checking this Mac…", main("Set up this Mac", () => void installAll(), true)];
  if (ready) return [signInUnchecked() ? "Yoke couldn't check whether you're signed in to Claude. If you are, name your first project." : "This Mac is ready. Name your first project.", null];
  if (steps.every((s) => s.done || s.id === "sign_in")) return ["Almost there: sign in to Claude.", main("Sign in to Claude", () => void run("sign_in"))];
  return ["Yoke adds everything its agents need to this Mac, with nothing for you to choose.", main(busy ? "Setting up…" : error ? "Try again" : "Set up this Mac", () => void installAll())];
}

export function setupView(): HTMLElement {
  // A sign-in Yoke couldn't check doesn't hold up someone who is signed in.
  const ready = steps.length > 0 && steps.every((s) => s.done || s.unchecked);
  const busy = working !== null || all;
  if (ready) {
    (storage ??= projectStorage()).element.disabled = busy;
    (first ??= firstProject((name, folder) => void addFirst(name, folder), () => !stopFor())).busy(busy, working === "open");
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
    ready && !checkError ? first?.element : null,
    error ? h("p", { class: "error" }, error.say) : null,
    h("div", { class: "actions" }, act, ...(ready && signInUnchecked() && !busy ? [button("Check again", () => void refreshSetup(), "link"), button("Sign in to Claude", () => void run("sign_in"), "link")] : []), button("Skip", () => (leave(), render()), "link")),
    steps.length || checkError ? fold : null,
  );
}
