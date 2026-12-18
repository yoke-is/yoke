import { call, render } from "../app";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { copyButton } from "./copyButton";

export interface CiPlan { repo: string; path: string; kind: string; runner: string; content: string; digest: string }
export interface CiEntry { at: number; project: string; action: "open" | "close"; ok: boolean; repo?: string; pr?: number; url?: string; reason?: string; undo?: string; command?: string }
export interface CiState { plan: CiPlan | null; reason: string | null; pending: CiEntry | null }
/** `showing`: the person pressed Add CI and is looking at the file; nothing is sent until Open pull request. */
export type Ci = { value?: CiState; loading: boolean; showing: boolean; busy: "opening" | "closing" | null; error?: string; command?: string };
const states = new Map<string, Ci>();

/** `keep`: an action's refusal stays shown after the reload that follows it. */
async function load(p: Project, s: Ci, keep?: string) {
  s.loading = true;
  render();
  try { s.value = await call<CiState>("starter_ci_state", { id: p.id }); s.error = keep; }
  catch (e) {
    // Refused before the swarm is ready: the app redraws once it is, and that draw reads again.
    if ((e as UiError | null)?.kind === "preparing" && !s.value) {
      if (states.get(p.id) === s) states.delete(p.id);
      return;
    }
    s.error = "Couldn't read this project for CI. Refresh to try again."; s.command = undefined;
  }
  s.loading = false;
  render();
}

async function act(p: Project, s: Ci, busy: "opening" | "closing") {
  if (s.busy) return;
  const digest = s.value?.plan?.digest;
  if (busy === "opening" && !digest) return;
  s.busy = busy;
  s.error = undefined;
  s.command = undefined;
  render();
  try {
    const entry = await call<CiEntry>(busy === "opening" ? "starter_ci_open" : "starter_ci_close", busy === "opening" ? { id: p.id, digest } : { id: p.id });
    if (!entry.ok) { s.error = entry.reason ?? "That didn't go through. Try again."; s.command = entry.command; }
    else s.showing = false;
  } catch (e) {
    const err = e as { kind?: string; message?: string } | null;
    s.error = err?.kind === "stopped" && err.message ? err.message : "That didn't go through. Try again.";
  } finally {
    s.busy = null;
    await load(p, s, s.error);
  }
}

export function reloadCi(p: Project) {
  const s = states.get(p.id);
  if (s && !s.busy && !s.loading) void load(p, s);
}

export function starterCi(p: Project): HTMLElement | null {
  let s = states.get(p.id);
  if (!s) {
    s = { loading: true, showing: false, busy: null };
    states.set(p.id, s);
    const current = s;
    queueMicrotask(() => void load(p, current));
  }
  const state = s;
  return ciSection(state, {
    show: () => { state.showing = true; state.error = undefined; render(); },
    cancel: () => { state.showing = false; render(); },
    open: () => void act(p, state, "opening"),
    close: () => void act(p, state, "closing"),
    openUrl: url => void call("open_url", { url }).catch(() => {}),
  });
}

/** The file as a diff of a new file: every line added. */
export const asDiff = (content: string) => content.replace(/\n$/, "").split("\n").map(l => `+${l}`).join("\n");

type Actions = { show: () => void; cancel: () => void; open: () => void; close: () => void; openUrl: (url: string) => void };

/** Kept apart from loading so each state renders without a backend. */
export function ciSection(s: Ci, a: Actions): HTMLElement | null {
  const v = s.value;
  const command = s.error && s.command ? s.command : null;
  const alert = s.error
    ? h("div", {}, h("p", { role: "alert" }, s.error),
      command ? h("div", { class: "deploy-ci-command" }, h("code", {}, command), copyButton(() => command, "Copy command")) : null)
    : null;
  if (!v) return s.error ? h("section", { class: "deploy-note deploy-ci", "aria-label": "Continuous integration" }, h("h3", {}, "Continuous integration"), alert) : null;
  const section = (...kids: (HTMLElement | string | null)[]) =>
    h("section", { class: "deploy-note deploy-ci", "aria-label": "Continuous integration" }, h("h3", {}, "Continuous integration"), ...kids, alert);
  const pending = v.pending;
  if (pending?.url && pending.pr) {
    const link = h("a", { href: pending.url, class: "deploy-live" }, `${pending.repo} pull request #${pending.pr}`);
    link.addEventListener("click", e => { e.preventDefault(); a.openUrl(pending.url!); });
    const closeBtn = button(s.busy === "closing" ? "Closing…" : "Close pull request", a.close, "ci-close");
    closeBtn.disabled = !!s.busy;
    return section(
      h("p", {}, "Yoke opened a pull request that adds a starter CI workflow. It runs once you merge it."),
      h("p", {}, link),
      h("div", { class: "deploy-actions" }, closeBtn),
    );
  }
  const plan = v.plan;
  if (!plan) return v.reason ? section(h("p", {}, v.reason)) : null;
  const where = `${plan.runner === "macos-latest" ? "GitHub's Mac runners" : "GitHub's Linux runners"} (${plan.runner})`;
  if (!s.showing) {
    const add = button("Add CI", a.show, "ci-add");
    add.disabled = s.loading;
    return section(
      h("p", {}, `Run this project's tests and build on every push and pull request, on ${where}, using your GitHub account's Actions minutes.`),
      h("div", { class: "deploy-actions" }, add),
    );
  }
  const openBtn = button(s.busy === "opening" ? "Opening…" : "Open pull request", a.open, "ci-open");
  openBtn.disabled = !!s.busy || s.loading;
  const cancel = button("Cancel", a.cancel, "ci-cancel");
  cancel.disabled = !!s.busy;
  return section(
    h("p", {}, `Opens a pull request in ${plan.repo} on a new branch, adding ${plan.path}. Nothing changes on your main branch until you merge it, and nothing is sent until you press Open pull request.`),
    h("pre", { class: "deploy-ci-diff", "aria-label": `New file ${plan.path}` }, `${plan.path}\n${asDiff(plan.content)}`),
    h("div", { class: "deploy-actions" }, openBtn, cancel),
  );
}
