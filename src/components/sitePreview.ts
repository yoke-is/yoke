import { call, render } from "../app";
import { button, h } from "../dom";
import type { Project } from "../logic";

/** GitHub check runs on the commit the project folder has checked out. */
export interface HeadChecks { sha: string; state: "passing" | "failing" | "pending" | "none" | "unknown"; failing: string[]; pending: string[] }
export interface SiteState { local: boolean; site: string | null; live: string | null; skipped?: string[] }
export interface DeployEntry { at: number; project: string; action: "deploy" | "take_down"; url?: string; ok: boolean; reason?: string; undo?: string; skipped?: string[] }
type Busy = "deploying" | "taking_down" | null;
/** `skipped`: the files the latest deploy left out because they look private. */
export type Preview = { value?: SiteState; loading: boolean; busy: Busy; error?: string; skipped?: string[] };
const previews = new Map<string, Preview>();

async function load(p: Project, s: Preview) {
  s.loading = true;
  render();
  try { s.value = await call<SiteState>("site_deploy_state", { id: p.id }); s.skipped = s.value.skipped; s.error = undefined; }
  catch { s.error = "Couldn't read this project's site. Try again."; }
  finally { s.loading = false; render(); }
}

async function act(p: Project, s: Preview, busy: "deploying" | "taking_down") {
  if (s.busy) return;
  s.busy = busy;
  s.error = undefined;
  render();
  try {
    const entry = await call<DeployEntry>(busy === "deploying" ? "site_deploy" : "site_take_down", { id: p.id });
    if (!entry.ok) s.error = entry.reason ?? "That didn't go through. Try again.";
    else {
      if (s.value) s.value = { ...s.value, live: entry.action === "deploy" ? entry.url ?? null : null };
      s.skipped = entry.action === "deploy" ? entry.skipped ?? [] : undefined;
    }
  } catch (e) {
    const err = e as { kind?: string; message?: string } | null;
    s.error = err?.kind === "stopped" && err.message ? err.message : "That didn't go through. Try again.";
  } finally { s.busy = null; render(); }
}

/** Read the project's site again, keeping what's shown until the answer comes (the Deploy tab's Refresh). */
export function reloadPreview(p: Project) {
  const s = previews.get(p.id);
  if (s && !s.busy && !s.loading) void load(p, s);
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
  return previewSection(state, () => void act(p, state, "deploying"), () => void act(p, state, "taking_down"), checks);
}

/** Kept apart from loading so each state renders without a backend. */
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

export function previewSection(s: Preview, deploy: () => void, takeDown: () => void, checks?: HeadChecks | null): HTMLElement | null {
  const v = s.value;
  if (!v) return s.error ? h("section", { class: "deploy-note deploy-preview", "aria-label": "Preview" }, h("h3", {}, "Preview"), h("p", { role: "alert" }, `${s.error} Refresh reads it again.`)) : null;
  if (!v.local) return null;
  const live = v.live;
  const deployBtn = button(s.busy === "deploying" ? "Deploying…" : live ? "Deploy again" : "Deploy preview", deploy, "deploy-site");
  deployBtn.disabled = !!s.busy || s.loading || v.site === null;
  const downBtn = live ? button(s.busy === "taking_down" ? "Taking down…" : "Take down", takeDown, "deploy-take-down") : null;
  if (downBtn) downBtn.disabled = !!s.busy || s.loading;
  const notice = v.site !== null && checks ? checksNotice(checks) : null;
  const link = live ? h("a", { href: live, class: "deploy-live" }, live.replace(/^https:\/\//, "")) : null;
  link?.addEventListener("click", e => { e.preventDefault(); void call("open_url", { url: live }).catch(() => {}); });
  return h("section", { class: "deploy-note deploy-preview", "aria-label": "Preview" },
    h("h3", {}, "Preview"),
    v.site === null
      ? h("p", {}, "No site found. Add an index.html, or build into dist, build, out or public.")
      : h("p", {}, live ? "Live at a public preview address, hidden from search engines." : `Publishes ${v.site ? `${v.site}/` : "the project folder"} to a public preview address.`),
    link ? h("p", {}, link) : null,
    live && s.skipped?.length ? h("p", { class: "deploy-skipped" }, `${s.skipped.length} ${s.skipped.length === 1 ? "file" : "files"} skipped because ${s.skipped.length === 1 ? "it looks" : "they look"} private: ${s.skipped.join(", ")}`) : null,
    notice ? h("p", { class: `deploy-checks ${checks!.state}`, role: "status" }, notice) : null,
    h("div", { class: "deploy-actions" }, deployBtn, downBtn),
    s.error ? h("p", { role: "alert" }, s.error) : null,
  );
}
