// Shared PR control, extracted from the task panel's reference renderer.
import { GitMerge, GitPullRequest, GitPullRequestClosed } from "lucide";
import { h, type Child } from "../dom";
import { prReferences, type PrRun } from "../prReferenceLogic";
import { icon } from "./icons";
import "./prPill.css";

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
const invokeApp: Invoke = async (cmd, args) => {
  const app = await import("../app");
  if (app.state?.role === "guest") throw { kind: "host_only" };
  return app.call(cmd, args);
};

type Info = { url: string; repo: string; state: "open" | "merged" | "closed" | null };
const caches = new WeakMap<Invoke, Map<string, { at: number; value: Promise<Info | null> }>>();
let active = 0;
const waiting: (() => void)[] = [];
/** Bound all automatic lookups, including links rendered outside chat. */
function scheduled<T>(job: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = () => {
      active++;
      void Promise.resolve().then(job).then(resolve, reject).finally(() => {
        active--;
        waiting.shift()?.();
      });
    };
    if (active < 4) start(); else waiting.push(start);
  });
}
/** Share queued reads; cache resolved values briefly and discard expired entries. */
function read(project: string | null, repo: string | null, number: number, invoke: Invoke): Promise<Info | null> {
  let pending = caches.get(invoke);
  if (!pending) { pending = new Map(); caches.set(invoke, pending); }
  for (const [key, entry] of pending) if (Date.now() - entry.at >= 60_000) pending.delete(key);
  const key = JSON.stringify([repo?.includes("/") ? null : project, repo, number]);
  const old = pending.get(key);
  if (old) return old.value;
  const entry = { at: Infinity, value: Promise.resolve<Info | null>(null) };
  entry.value = scheduled(() => invoke<Info>("pull_request", { id: project, repo, number })).then(info => {
    entry.at = Date.now();
    return info;
  }, error => {
    if (error?.kind === "stopped" || error?.kind === "host_only") pending.delete(key);
    else entry.at = Date.now();
    return null;
  });
  pending.set(key, entry);
  return entry.value;
}

export function prPill(ref: Extract<PrRun, { kind: "pr" }>, project: string | null, invoke: Invoke = invokeApp): HTMLElement {
  let url = ref.url ?? (ref.repo?.includes("/") ? `https://github.com/${ref.repo}/pull/${ref.number}` : null);
  const status = h("span", { class: "pr-state" }, " · …");
  const glyph = icon(GitPullRequest, 12);
  const pill = h("button", { type: "button", role: "link", class: "chip task-reference pr-pill", title: "Reading pull request state" }, glyph, h("span", { class: "pr-label" }, ref.text), status);
  if (url) pill.dataset.href = url;
  pill.disabled = !url;
  pill.addEventListener("pointerdown", e => e.stopPropagation());
  pill.addEventListener("click", e => {
    e.stopPropagation();
    if (url) void invoke("open_url", { url }).catch(err => console.error("open PR", err));
  });
  void read(project, ref.repo, ref.number, invoke).then(info => {
    if (info) {
      url = ref.url ?? info.url;
      pill.dataset.href = url;
      if (info.state) pill.dataset.state = info.state;
      pill.disabled = false;
      status.textContent = ` · ${info.state ?? "state unavailable"}`;
      glyph.replaceWith(icon(info.state === "merged" ? GitMerge : info.state === "closed" ? GitPullRequestClosed : GitPullRequest, 12));
      pill.title = info.state ? `${info.repo}#${ref.number} · ${info.state} · Open on GitHub` : "Couldn't confirm this pull request exists · Open its destination on GitHub";
    } else {
      status.textContent = " · state unavailable";
      pill.title = url ? "Couldn't confirm this pull request exists · Open its destination on GitHub" : "Pull request details unavailable";
    }
  });
  return pill;
}

/** Code and existing links are excluded by the caller's Markdown traversal. */
export function prText<T extends Child>(text: string, project: string | null, decorate: (text: string) => T[], invoke?: Invoke, prContext?: boolean): (T | HTMLElement)[];
export function prText(text: string, project: string | null): (string | HTMLElement)[];
export function prText(text: string, project: string | null, decorate: (text: string) => Child[] = t => [t], invoke: Invoke = invokeApp, prContext = false): Child[] {
  return prReferences(text, prContext).flatMap(ref => ref.kind === "pr" ? [prPill(ref, project, invoke)] : decorate(ref.text));
}
