// Deploy tab > Knightwatch reviews: the project's open pull requests, and asking for a review of
// one. The review runs on this Mac, on the person's own plans, and nothing is posted to GitHub.
import { call, render } from "../app";
import type { Project } from "../logic";
import type { KnightwatchMode } from "../knightwatchSettings";

export interface Pull { number: number; title: string; head: string; review: "pending" | "running" | "failed" | null;
  /** Why it can't be reviewed here, if it can't. */
  refused?: string | null }
export interface Pulls { mode: KnightwatchMode; pulls: Pull[] }
export interface Setup { ready: boolean; installed: boolean; missing: string[] }
/** What the section draws. `setup` is missing until it has been checked. */
export interface Ask {
  project: string;
  /** Null when they weren't read: the project is Off, or `error` says why. */
  pulls: Pull[] | null;
  mode?: KnightwatchMode;
  setup?: Setup;
  installing: boolean;
  /** The pull request whose request is being sent. */
  asking: number | null;
  error?: string;
  review: (pr: number) => void;
  install: () => void;
}

type State = { value?: Pulls | null; setup?: Setup; installing: boolean; asking: number | null; error?: string; loading: boolean; timer?: ReturnType<typeof setTimeout> };
const states = new Map<string, State>();
export const POLL_MS = 15_000;

const why = (e: unknown, fallback: string) => (e as { message?: string } | null)?.message || fallback;
const active = (v?: Pulls | null) => new Set((v?.pulls ?? []).filter(p => p.review === "pending" || p.review === "running").map(p => p.number));

/** `finished` runs when a review that was waiting or running has ended, so its verdict is read. */
async function readPulls(p: Project, s: State, finished: () => void) {
  const before = active(s.value);
  s.value = await call<Pulls | null>("knightwatch_pulls", { id: p.id });
  const now = active(s.value);
  if ([...before].some(n => !now.has(n))) finished();
}

async function load(p: Project, s: State, finished: () => void) {
  if (s.loading) return;
  s.loading = true;
  s.error = undefined;
  try {
    await readPulls(p, s, finished);
    if (s.value && s.value.mode !== "off") s.setup = await call<Setup>("knightwatch_setup");
  } catch (e) { s.error = why(e, "Couldn't read this project's pull requests. Refresh to try again."); }
  finally { s.loading = false; render(); }
}

/** While a review waits or runs and the tab is open, look again; a failed look keeps what was shown. */
function follow(p: Project, s: State, finished: () => void) {
  if (s.timer || !active(s.value).size) return;
  s.timer = setTimeout(() => {
    s.timer = undefined;
    if (!document.querySelector(`.deploy-kw[data-project="${CSS.escape(p.id)}"]`)) return;
    void readPulls(p, s, finished).catch(() => {}).finally(render);
  }, POLL_MS);
}

async function review(p: Project, s: State, pr: number, finished: () => void) {
  if (s.asking !== null) return;
  s.asking = pr;
  s.error = undefined;
  render();
  try {
    await call("knightwatch_review", { id: p.id, pr });
    await readPulls(p, s, finished);
  } catch (e) { s.error = why(e, "The review didn't start. Try again."); }
  finally { s.asking = null; render(); }
}

async function install(s: State) {
  if (s.installing) return;
  s.installing = true;
  s.error = undefined;
  render();
  try { s.setup = await call<Setup>("install_knightwatch"); }
  catch (e) { s.error = `Knightwatch wasn't installed: ${why(e, "try again")}`; }
  finally { s.installing = false; render(); }
}

export function reloadAsk(p: Project, finished: () => void) {
  const s = states.get(p.id);
  if (s) void load(p, s, finished);
}

/** Null until the pull requests are read, and for a project Knightwatch can't review here. */
export function knightwatchAsk(p: Project, finished: () => void): Ask | null {
  let s = states.get(p.id);
  if (!s) {
    s = { installing: false, asking: null, loading: false };
    states.set(p.id, s);
    const first = s;
    queueMicrotask(() => void load(p, first, finished));
  }
  const state = s;
  follow(p, state, finished);
  if (!state.value && !state.error) return null;
  return {
    project: p.id, pulls: state.value && state.value.mode !== "off" ? state.value.pulls : null, mode: state.value?.mode, setup: state.setup, installing: state.installing, asking: state.asking, error: state.error,
    review: pr => void review(p, state, pr, finished),
    install: () => void install(state),
  };
}
