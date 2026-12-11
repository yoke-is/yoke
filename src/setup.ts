/** Host setup: the first-launch checklist that gets a fresh Mac ready to host. */
import { open } from "@tauri-apps/plugin-dialog";
import { call, loadProjects, render, select, state } from "./app";
import { button, h } from "./dom";
import type { Project, UiError } from "./logic";

export type Step = { id: string; done: boolean; detail: string };

/** Each step's name and the button that does it. */
const LABELS: Record<string, [string, string]> = {
  kitchen: ["kitchen", "Install"],
  bd: ["bd (beads)", "Install"],
  claude: ["Claude Code", "Install"],
  tmux: ["tmux", "Use Yoke's"],
  sign_in: ["Sign in to Claude", "Sign in…"],
};

let steps: Step[] = [];
let working: string | null = null;
let error: string | null = null;
let signingIn = false;

/** Load the steps; whether any is left to do. */
export async function needsSetup(): Promise<boolean> {
  await refreshSetup();
  return steps.some((s) => !s.done);
}

export async function refreshSetup() {
  try {
    steps = await call<Step[]>("setup_status");
  } catch (e) {
    error = (e as UiError).message;
  }
  render();
}

async function run(id: string) {
  working = id;
  error = null;
  render();
  try {
    await call("setup_install", { step: id });
    if (id === "sign_in") signingIn = true;
  } catch (e) {
    error = `${LABELS[id]?.[0] ?? id}: ${(e as UiError).message}`;
  } finally {
    working = null;
    await refreshSetup();
  }
}

/** Install every missing tool in order, stopping at the first failure; sign-in stays the host's. */
export async function installAll() {
  for (const s of steps.filter((s) => !s.done && s.id !== "sign_in")) {
    await run(s.id);
    if (error) return;
  }
}

async function openSous() {
  const folder = await open({ directory: true, multiple: false });
  if (typeof folder !== "string") return;
  working = "open";
  error = null;
  render();
  try {
    const p = await call<Project>("setup_open", { folder });
    state.setup = false;
    await loadProjects();
    select(p.id);
  } catch (e) {
    error = `Opening the kitchen: ${(e as UiError).message}`;
  } finally {
    working = null;
    render();
  }
}

export function setupView(): HTMLElement {
  const ready = steps.length > 0 && steps.every((s) => s.done);
  const busy = working !== null;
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
    h("h2", {}, "Host setup"),
    h("p", { class: "note" }, "Yoke runs your agents with kitchen, Claude Code, bd and tmux. It installs what's missing into ~/.local/bin; no Homebrew or admin rights needed."),
    h("ul", { class: "setup-steps" }, ...steps.map(row)),
    signingIn && !steps.find((s) => s.id === "sign_in")?.done
      ? h("p", { class: "note" }, "Sign in in the Terminal window, then come back. ", button("Check again", () => void refreshSetup(), "link"))
      : null,
    error ? h("p", { class: "error" }, error) : null,
    h(
      "div",
      { class: "actions" },
      ready ? null : button("Install what's missing", () => void installAll(), "btn"),
      button(working === "open" ? "Opening…" : "Choose a folder and open its sous…", () => void openSous(), ready && !busy ? "btn" : "btn secondary"),
      button("Skip", () => ((state.setup = false), render()), "link"),
    ),
  );
}
