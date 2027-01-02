// Shared PR control, extracted from the task panel's reference renderer.
import { GitMerge, GitPullRequest, GitPullRequestClosed } from "lucide";
import { h, type Child } from "../dom";
import { prReferences, type PrRun } from "../prReferenceLogic";
import { onNextEvent } from "../messageReads";
import { connectionsRunning } from "../stopSignal";
import { icon } from "./icons";
import "./prPill.css";

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
const invokeApp: Invoke = async (cmd, args) => {
  const app = await import("../app");
  if (cmd !== "open_url" && app.state?.role === "guest") throw { kind: "host_only" };
  return app.call(cmd, args);
};

type Info = { url: string; repo: string; state: "open" | "merged" | "closed" | null };
const CACHE_MS = 60_000;
const RETRY_MS = CACHE_MS + 250;
/** `known`: the last answer to each read, kept past its expiry, so a pill drawn again is whole at once. */
type Cache = { round: number; entries: Map<string, { at: number; value: Promise<Info | null> }>; known: Map<string, Info> };
const caches = new WeakMap<Invoke, Cache>();
/** How many state reads run at once: the Mac asks GitHub about all of them in one call. */
const SLOTS = 50;
let active = 0;
const waiting: (() => void)[] = [];
/** Bound concurrent GitHub state lookups, including links rendered outside chat. */
function scheduled<T>(job: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = () => {
      active++;
      void Promise.resolve().then(job).then(resolve, reject).finally(() => {
        active--;
        waiting.shift()?.();
      });
    };
    if (active < SLOTS) start(); else waiting.push(start);
  });
}
/** The origin is shared by every PR number in the same project and repository. */
const keyOf = (project: string | null, repo: string | null, number: number, destinationOnly: boolean) =>
  JSON.stringify([repo?.includes("/") ? null : project, repo, destinationOnly ? null : number]);
/** Share queued reads; cache resolved values briefly and discard expired entries. They all expire
 *  together, once a minute, so the reads that follow are asked together too, however far apart
 *  their pills were drawn. */
function read(project: string | null, repo: string | null, number: number, invoke: Invoke, destinationOnly = false): Promise<Info | null> {
  const now = Date.now();
  let cache = caches.get(invoke);
  if (!cache) { cache = { round: now, entries: new Map(), known: new Map() }; caches.set(invoke, cache); }
  const { entries: pending, known } = cache;
  // The clock can also be set back, which would leave every read looking new.
  if (now - cache.round >= CACHE_MS || now < cache.round) {
    cache.round = now;
    for (const [key, entry] of pending) if (entry.at !== Infinity) pending.delete(key);
  }
  const key = keyOf(project, repo, number, destinationOnly);
  const old = pending.get(key);
  if (old) return old.value;
  const entry = { at: Infinity, value: Promise.resolve<Info | null>(null) };
  const args = { id: project, repo, number, ...(destinationOnly ? { destinationOnly } : {}) };
  const lookup = () => invoke<Info>("pull_request", args);
  entry.value = (destinationOnly ? Promise.resolve().then(lookup) : scheduled(lookup)).then(info => {
    // Merged is final, so it is never read again.
    if (info?.state !== "merged") entry.at = Date.now();
    if (info) known.set(key, info);
    return info;
  }, error => {
    if (error?.kind === "stopped" || error?.kind === "host_only") pending.delete(key);
    else entry.at = Date.now();
    return null;
  });
  pending.set(key, entry);
  return entry.value;
}

/** The repository `ref` is in, as last read: null when it was never found. */
function knownRepo(ref: Extract<PrRun, { kind: "pr" }>, project: string | null, invoke: Invoke): string | null {
  return ref.repo?.includes("/") ? ref.repo : caches.get(invoke)?.known.get(keyOf(project, ref.repo, ref.number, true))?.repo ?? null;
}

const reads = new WeakMap<Element, () => void>();
/** Read the state again of each pull request in `root` that can still change, for a list that keeps
 *  its pills between redraws. The cache bounds it to one read a minute each, and nothing is read
 *  in a window nobody can see or while everything is stopped. */
export function rereadPrPills(root: ParentNode): void {
  for (const pill of root.querySelectorAll(".pr-pill")) rereadPrPill(pill as HTMLElement);
}

function rereadPrPill(pill: HTMLElement) {
  if (!document.hidden && connectionsRunning() && pill.dataset.state !== "merged") reads.get(pill)?.();
}

export function prPill(ref: Extract<PrRun, { kind: "pr" }>, project: string | null, invoke: Invoke = invokeApp): HTMLElement {
  let repo = knownRepo(ref, project, invoke) ?? ref.repo;
  let url = ref.url ?? (repo?.includes("/") ? `https://github.com/${repo}/pull/${ref.number}` : null);
  // A repository found by an earlier read is asked about again: the project's can change.
  let settled = !!ref.url || !!ref.repo?.includes("/");
  const status = h("span", { class: "pr-state" }, " · …");
  let glyph = icon(GitPullRequest, 12);
  const pill = h("button", { type: "button", role: "link", class: "chip task-reference pr-pill", title: "Reading pull request state" }, glyph, h("span", { class: "pr-label" }, ref.text), status);
  if (url) pill.dataset.href = url;
  pill.disabled = !url;
  pill.addEventListener("pointerdown", e => e.stopPropagation());
  pill.addEventListener("click", e => {
    e.stopPropagation();
    if (url) void invoke("open_url", { url }).catch(err => console.error("open PR", err));
  });
  let shown: Info["state"] | undefined;
  const mark = (state: Info["state"]) => {
    if (state === shown) return;
    shown = state;
    const next = icon(state === "merged" ? GitMerge : state === "closed" ? GitPullRequestClosed : GitPullRequest, 12);
    glyph.replaceWith(next);
    glyph = next;
    if (state) pill.dataset.state = state;
    else delete pill.dataset.state;
    status.textContent = ` · ${state ?? "state unavailable"}`;
  };
  const refresh = async (retries: number) => {
    if (!settled) {
      const destination = await read(project, ref.repo, ref.number, invoke, true);
      if (destination) {
        settled = true;
        repo = destination.repo;
        url = `https://github.com/${repo}/pull/${ref.number}`;
        pill.dataset.href = url;
        pill.disabled = false;
      }
    }
    const info = url ? await read(project, repo, ref.number, invoke) : null;
    mark(info?.state ?? null);
    if (info?.state) {
      pill.title = `${info.repo}#${ref.number} · ${info.state} · Open on GitHub`;
      return;
    }
    pill.title = url ? "Couldn't confirm this pull request exists · Open its destination on GitHub" : "Pull request details unavailable";
    if (retries > 0) setTimeout(() => { if (pill.isConnected) void refresh(retries - 1); }, RETRY_MS);
  };
  reads.set(pill, () => void refresh(0));
  onNextEvent(() => rereadPrPill(pill));
  void refresh(2);
  return pill;
}

/** A number that may be a pull request stays text until GitHub confirms one exists there, and
 *  then becomes its pill. Drawn again once confirmed, it is a pill from the start. */
function confirmed(ref: Extract<PrRun, { kind: "pr" }>, project: string | null, invoke: Invoke): Text | HTMLElement {
  const found = knownRepo(ref, project, invoke);
  if (found && caches.get(invoke)?.known.get(keyOf(project, found, ref.number, false))?.state) return prPill(ref, project, invoke);
  const text = document.createTextNode(ref.text);
  let pill: HTMLElement | undefined;
  const check = async (retries: number) => {
    const repo = ref.repo?.includes("/") ? ref.repo : (await read(project, ref.repo, ref.number, invoke, true))?.repo;
    const info = repo ? await read(project, repo, ref.number, invoke) : null;
    if (!text.parentNode) return;
    if (info?.state) {
      pill = prPill(ref, project, invoke);
      // A closed line is one stop for the Tab key. chatView.ts sets that for the pills a line is
      // drawn with, and again for all of them when it opens or closes; this one came in between.
      if (text.parentElement?.closest("details:not([open]) > summary")) pill.tabIndex = -1;
      text.replaceWith(pill);
    }
    // A failed read looks the same as no such pull request; try again while it is shown.
    else if (retries > 0) setTimeout(() => { if (text.isConnected) void check(retries - 1); }, RETRY_MS);
  };
  void check(2);
  onNextEvent(() => {
    if (pill) rereadPrPill(pill);
    else if (!document.hidden && connectionsRunning()) void check(0);
  });
  return text;
}

/** Code and existing links are excluded by the caller's Markdown traversal. `agent`: an agent's
 *  message, whose bare numbers can be pull requests without saying so. */
export function prText<T extends Child>(text: string, project: string | null, decorate: (text: string) => T[], invoke: Invoke | undefined, prContext: boolean, agent: true): (T | HTMLElement | Text)[];
export function prText<T extends Child>(text: string, project: string | null, decorate: (text: string) => T[], invoke?: Invoke, prContext?: boolean): (T | HTMLElement)[];
export function prText(text: string, project: string | null): (string | HTMLElement)[];
export function prText(text: string, project: string | null, decorate: (text: string) => Child[] = t => [t], invoke: Invoke = invokeApp, prContext = false, agent = false): Child[] {
  return prReferences(text, prContext, agent).flatMap(ref => ref.kind === "text" ? decorate(ref.text) : ref.confirm ? [confirmed(ref, project, invoke)] : [prPill(ref, project, invoke)]);
}
