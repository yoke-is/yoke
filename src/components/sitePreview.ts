import { call, render } from "../app";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { packLine, type Pack } from "./deployPackLogic";
import { historyLines, undoesRollBack, type DeployEntry } from "./deployHistoryLogic";

/** GitHub check runs on the commit the project folder has checked out. */
export interface HeadChecks { sha: string; state: "passing" | "failing" | "pending" | "none" | "unknown"; failing: string[]; pending: string[] }
export type { DeployEntry };
/** `history`: the project's deploys, rollbacks and takedowns, newest first. */
export interface SiteState { local: boolean; site: string | null; live: string | null; access?: "public" | "permissioned" | null; skipped?: string[]; history?: DeployEntry[]; can_roll_back?: boolean; pack?: Pack | null }
type Action = "deploying" | "taking_down" | "rolling_back";
type Busy = Action | null;
const COMMAND: Record<Action, string> = { deploying: "site_deploy", taking_down: "site_take_down", rolling_back: "site_roll_back" };
/** `skipped`: the files the latest deploy left out because they look private. */
export type Preview = { value?: SiteState; loading: boolean; busy: Busy; accessBusy?: boolean; error?: string; skipped?: string[] };
const previews = new Map<string, Preview>();

async function load(p: Project, s: Preview) {
  s.loading = true;
  render();
  try { s.value = await call<SiteState>("site_deploy_state", { id: p.id }); s.skipped = s.value.skipped; s.error = undefined; }
  catch { s.error = "Couldn't read this project's site. Try again."; }
  finally { s.loading = false; render(); }
}

/** After an action: the history and whether Roll back has somewhere to go come from the log.
 * The action's own answer already set the address. */
async function refreshHistory(p: Project, s: Preview) {
  try {
    const { history, can_roll_back, access } = await call<SiteState>("site_deploy_state", { id: p.id });
    if (s.value) s.value = { ...s.value, history, can_roll_back, access };
    render();
  } catch { /* the next Refresh reads it */ }
}

async function act(p: Project, s: Preview, busy: Action) {
  if (s.busy || s.accessBusy) return;
  s.busy = busy;
  s.error = undefined;
  render();
  try {
    const entry = await call<DeployEntry>(COMMAND[busy], { id: p.id });
    if (!entry.ok) s.error = entry.reason ?? "That didn't go through. Try again.";
    else {
      if (s.value) s.value = { ...s.value, live: entry.action === "take_down" ? null : entry.url ?? null };
      // A rollback's files are an earlier upload's, whose skipped list the log doesn't repeat.
      s.skipped = entry.action === "deploy" ? entry.skipped ?? [] : undefined;
      void refreshHistory(p, s);
    }
  } catch (e) {
    const err = e as { kind?: string; message?: string } | null;
    s.error = err?.kind === "stopped" && err.message ? err.message : "That didn't go through. Try again.";
  } finally { s.busy = null; render(); }
}

/** Read the project's site again, keeping what's shown until the answer comes (the Deploy tab's Refresh). */
export function reloadPreview(p: Project) {
  const s = previews.get(p.id);
  if (s && !s.busy && !s.accessBusy && !s.loading) void load(p, s);
}

export function sitePreview(p: Project, checks?: HeadChecks | null): HTMLElement | null {
  let s = previews.get(p.id);
  if (!s) {
    s = { loading: true, busy: null };
    previews.set(p.id, s);
    const current = s;
    queueMicrotask(() => void load(p, current));
  }
  const state = s;
  return previewSection(state, () => void act(p, state, "deploying"), () => void act(p, state, "taking_down"), checks, () => void act(p, state, "rolling_back"), async access => {
    if (state.busy || state.accessBusy || state.loading) return;
    state.accessBusy = true; state.error = undefined; render();
    try { await call("site_access_set", { id: p.id, access }); await load(p, state); }
    catch { await load(p, state); state.error = "Couldn't finish saving preview access. Check the current setting before retrying."; }
    finally { state.accessBusy = false; render(); }
  }, () => { void call("site_preview_open", { id: p.id }).catch(() => { state.error = "Couldn't open the preview. Sign in and try again."; render(); }); });
}

/** A warning, never a block: Deploy stays available whatever the checks say. Passing checks need no line. */
export function checksNotice(c: HeadChecks): string | null {
  const at = c.sha.slice(0, 7);
  switch (c.state) {
    case "failing": return `Checks on ${at} are failing: ${c.failing.join(", ")}.${c.pending.length ? ` Still running: ${c.pending.join(", ")}.` : ""}`;
    case "pending": return `Checks on ${at} are still running: ${c.pending.join(", ")}.`;
    case "none": return `No checks ran on this commit (${at}).`;
    case "unknown": return `Couldn't read GitHub checks for ${at}.`;
    case "passing": return null;
  }
}

/** Kept apart from loading so each state renders without a backend. */
export function previewSection(s: Preview, deploy: () => void, takeDown: () => void, checks?: HeadChecks | null, rollBack: () => void = () => {}, changeAccess: (access: "public" | "permissioned") => void = () => {}, openPreview?: () => void): HTMLElement | null {
  const v = s.value;
  if (!v) return s.error ? h("section", { class: "deploy-note deploy-preview", "aria-label": "Preview" }, h("h3", {}, "Preview"), h("p", { role: "alert" }, `${s.error} Refresh reads it again.`)) : null;
  if (!v.local) return null;
  const live = v.live;
  const paused = v.pack?.state === "paused";
  const select = h("select", { "aria-label": "Preview access" }, h("option", { value: "permissioned" }, "Permissioned"), h("option", { value: "public" }, "Public"));
  select.value = v.access ?? "permissioned";
  select.disabled = !live || !v.access || s.loading || !!s.busy || !!s.accessBusy;
  select.addEventListener("change", () => { const value = select.value; select.value = v.access ?? "permissioned"; if (value === "public" || value === "permissioned") changeAccess(value); });
  const deployBtn = button(s.busy === "deploying" ? "Deploying…" : live ? "Deploy again" : "Deploy preview", deploy, "deploy-site");
  deployBtn.disabled = !!s.busy || !!s.accessBusy || s.loading || v.site === null;
  const downBtn = live ? button(s.busy === "taking_down" ? "Taking down…" : "Take down", takeDown, "deploy-take-down") : null;
  if (downBtn) downBtn.disabled = !!s.busy || !!s.accessBusy || s.loading;
  // Rolling back again returns to the newer upload, so after a rollback the button says so.
  const undoing = undoesRollBack(v.history ?? []);
  // A paused preview is never offered Roll back: the upload before its paused page is the site
  // that went unpaid, and the relay refuses it.
  const backBtn = live && v.can_roll_back && !paused ? button(s.busy === "rolling_back" ? "Rolling back…" : undoing ? "Undo roll back" : "Roll back", rollBack, "deploy-roll-back") : null;
  if (backBtn) backBtn.disabled = !!s.busy || !!s.accessBusy || s.loading;
  const now = Date.now();
  const history = v.history?.length
    ? h("ol", { class: "deploy-history", "aria-label": "Deploy history" }, ...historyLines(v.history, now).map(line => h("li", {}, line)))
    : null;
  const notice = v.site !== null && checks ? checksNotice(checks) : null;
  const link = live ? h("a", { href: live, class: "deploy-live" }, live.replace(/^https:\/\//, "")) : null;
  link?.addEventListener("click", e => { e.preventDefault(); if (openPreview) openPreview(); else void call("open_url", { url: live }).catch(() => {}); });
  return h("section", { class: "deploy-note deploy-preview", "aria-label": "Preview" },
    h("h3", {}, "Preview"),
    v.site === null
      ? h("p", {}, "No site found. Add an index.html, or build into dist, build, out or public.")
      : h("p", {}, paused ? "Preview paused." : live ? v.access === "public" ? "Public: anyone with the address can open it." : v.access === "permissioned" ? "Permissioned: only signed-in project members can open it." : "Preview access couldn't be read. Refresh to check it." : `Publishes ${v.site ? `${v.site}/` : "the project folder"}. New previews are Permissioned.`),
    h("label", {}, "Access ", select),
    link ? h("p", {}, link) : null,
    v.site !== null || live || paused ? (line => h("p", { class: line.paused ? "deploy-pack paused" : "deploy-pack", ...(line.paused ? { role: "status" } : {}) }, line.text))(packLine(v.pack, !!live)) : null,
    live && s.skipped?.length ? h("p", { class: "deploy-skipped" }, `${s.skipped.length} ${s.skipped.length === 1 ? "file" : "files"} skipped because ${s.skipped.length === 1 ? "it looks" : "they look"} private: ${s.skipped.join(", ")}`) : null,
    notice ? h("p", { class: `deploy-checks ${checks!.state}`, role: "status" }, notice) : null,
    h("div", { class: "deploy-actions" }, deployBtn, backBtn, downBtn),
    s.error ? h("p", { role: "alert" }, s.error) : null,
    history ? h("h4", {}, "History") : null,
    history,
  );
}
