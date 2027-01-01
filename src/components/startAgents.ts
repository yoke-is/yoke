import { call, refreshProject, render, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import { restartOf } from "../kitchenRestartLogic";
import { isRemote, type Project, type UiError } from "../logic";
import { browserGuest } from "../platform";
import { withSettingsLinks } from "../settingsLink";
import { connectionsRunning } from "../stopSignal";
import { fixButton, forgetOffer } from "./repairSession";
import { FIX_LABELS, startProblem, type Fix, type Pressed, type StartProblem } from "../startAgentsLogic";

/** Whether a project's Mac can start its agents safely; "unchecked" when asking failed. */
type Offer = boolean | "unchecked" | undefined;
/** Each project's, asked while its agents are down; undefined until it answers. */
const offers = new Map<string, Offer>();
/** The projects whose offer needn't be asked for now. */
const asked = new Set<string>();
/** How long after a failed check the next is asked for. */
const CHECK_AGAIN_MS = 10_000;

type Press = { doing: "start" | Fix | null; problem: StartProblem | null; fixFailed: string | null };
/** Each project's last press, kept until its agents run. */
const presses = new Map<string, Press>();
const none: Press = { doing: null, problem: null, fixFailed: null };
/** Each project whose waiting work is being handed out, or couldn't be. */
const handOuts = new Map<string, "doing" | "failed">();

/** Whether `p`'s stopped agents can be started: undefined while that is being asked. */
export function canStart(p: Project): Offer {
  if (browserGuest) return false;
  if (!asked.has(p.id)) {
    asked.add(p.id);
    void call<boolean>("agents_can_start", { id: p.id }).then((can): Offer => can === true, (): Offer => "unchecked").then((can) => {
      // They came back meanwhile.
      if (!asked.has(p.id)) return;
      offers.set(p.id, can);
      // The next draw asks again, if one still needs to know.
      if (can === "unchecked") setTimeout(() => { asked.delete(p.id); render(); }, CHECK_AGAIN_MS);
      render();
    });
  }
  return offers.get(p.id);
}

/** Forgets what was asked and pressed for each project whose agents run again. */
export function forgetStarted() {
  for (const id of new Set([...asked, ...offers.keys(), ...presses.keys()])) {
    const st = state.status.get(id);
    if (st === "loading" || restartOf(st)) continue;
    forgetOffer(id);
    asked.delete(id);
    offers.delete(id);
    if (!presses.get(id)?.doing) presses.delete(id);
  }
}

async function start(p: Project) {
  if (presses.get(p.id)?.doing) return;
  presses.set(p.id, { ...none, doing: "start" });
  render();
  let next: Press;
  try {
    const r = await call<Pressed>("start_agents", { id: p.id });
    next = { ...none, problem: startProblem(r, isRemote(p.kitchen.host) ? p.kitchen.host : null) };
  } catch (e) {
    next = { ...none, problem: { says: "Yoke couldn't start these agents.", fix: null, details: (e as UiError).message ?? String(e) } };
  }
  presses.set(p.id, next);
  // Signed in or updated since, Fix with Claude may be possible now.
  forgetOffer(p.id);
  // Back or not, the status says how they stand now.
  await refreshProject(p.id);
  const ended = next.problem?.says ?? (waits(p) ? HELD : `${p.name}'s agents are back.`);
  // Loaded here: it reads the app as it loads, and this module also loads before the app has.
  void import("./listenButton").then(({ say }) => say(ended));
}

async function fix(p: Project, what: Fix) {
  const press = presses.get(p.id);
  if (!press || press.doing) return;
  presses.set(p.id, { ...press, doing: what, fixFailed: null });
  render();
  try {
    await (what === "space" ? call("open_storage") : call("setup_install", { step: what }));
    // Installed: the cause is gone. The other two only open the place, and the person does the rest.
    presses.set(p.id, what === "claude" ? none : press);
  } catch (e) {
    presses.set(p.id, { ...press, fixFailed: `That didn't work: ${(e as UiError).message ?? String(e)}` });
  }
  render();
}

/** What the last press on `p` came to, in words, for the note that says its agents are down. */
export const startSays = (p: Project): StartProblem | null => presses.get(p.id)?.problem ?? null;

/** The words and buttons that start `p`'s agents. The cause's own fix is the main button, or Fix with
 *  Claude (`fixable`) after a start that didn't work for a cause without one; `failed` is one Yoke tried. */
export function startParts(p: Project, place: string, fixable: boolean, failed: boolean): { words: HTMLElement[]; acts: HTMLElement[] } {
  const { doing, problem, fixFailed } = presses.get(p.id) ?? none;
  const act = (what: "start" | Fix, label: string, main: boolean, run: () => void) => {
    const b = withContext(focusKeyed(button(label, run, main ? "btn primary" : "btn"), `restart-${what === "start" ? "start" : "fix"}:${place}:${p.id}`, `restart-start:${place}:${p.id}`), controlContext(`${label}, for ${p.name}'s agents`, p));
    b.disabled = doing !== null;
    return b;
  };
  const cause = problem?.fix ?? null;
  // No repair changes a version that doesn't match: the words above say what does.
  const claude = fixable && !cause && !problem?.version && (failed || !!problem) && doing === null;
  return {
    words: [
      ...(problem ? [h("p", { class: "restart-problem" }, ...withSettingsLinks(problem.says))] : []),
      ...(fixFailed ? [h("p", { class: "restart-problem" }, fixFailed)] : []),
    ],
    acts: [
      ...(cause ? [act(cause, doing === "claude" ? "Installing Claude Code…" : FIX_LABELS[cause], true, () => void fix(p, cause))] : []),
      ...(claude ? [fixButton(p, place, true)] : []),
      act("start", doing === "start" ? "Starting…" : problem ? "Try again" : "Start agents", !cause && !claude, () => void start(p)),
      ...(fixable && !claude ? [fixButton(p, place, false)] : []),
    ],
  };
}

export const HELD = "These agents are back, but the work that was waiting for them hasn't been handed out.";

/** Whether `p`'s agents run while Kitchen still holds back their work, as its status has it. */
function waits(p: Project): boolean {
  const st = state.status.get(p.id);
  return !!st && st !== "loading" && !("kind" in st) && !!st.awaiting_release;
}

async function handOut(p: Project) {
  if (handOuts.get(p.id) === "doing") return;
  handOuts.set(p.id, "doing");
  render();
  const done = await call<boolean>("hand_out_work", { id: p.id }).catch(() => false);
  if (!done) handOuts.set(p.id, "failed");
  // Handed out or not, the status says whether any still waits.
  await refreshProject(p.id);
  if (done) handOuts.delete(p.id);
}

/** What the agents panel and the chat (`place`) say of agents that run while Kitchen still holds back
 *  their work, whatever left it so: its status alone decides. Null otherwise, while a start that
 *  releases it is under way, and while everything is stopped. */
export function heldNote(p: Project, place: "panel" | "chat"): HTMLElement | null {
  if (!waits(p)) {
    if (handOuts.get(p.id) === "failed") handOuts.delete(p.id);
    return null;
  }
  if (!connectionsRunning() || presses.get(p.id)?.doing === "start") return null;
  const hand = handOuts.get(p.id);
  const b = withContext(focusKeyed(button(hand === "doing" ? "Handing it out…" : "Hand it out", () => void handOut(p), "btn primary"), `restart-held:${place}:${p.id}`), controlContext(`Hand ${p.name}'s agents the work that was waiting`, p));
  b.disabled = hand === "doing";
  return h("div", { class: "note restart-off restart-held" }, h("p", {}, HELD),
    hand === "failed" ? h("p", { class: "restart-problem" }, "That didn't work. Try again.") : null, b);
}
