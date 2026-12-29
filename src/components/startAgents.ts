import { call, refreshProject, render, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import { restartOf } from "../kitchenRestartLogic";
import { isRemote, type Project, type UiError } from "../logic";
import { browserGuest } from "../platform";
import { withSettingsLinks, openSettingsSection } from "../settingsLink";
import { FIX_LABELS, startProblem, type Fix, type Pressed, type StartProblem } from "../startAgentsLogic";

/** Whether each project's Mac can start its agents safely, asked once while they are down; undefined
 *  until it answers. */
const offers = new Map<string, boolean | undefined>();

type Press = { doing: "start" | Fix | null; problem: StartProblem | null; fixFailed: string | null; held: boolean };
/** Each project's last press, kept until its agents run. */
const presses = new Map<string, Press>();
const none: Press = { doing: null, problem: null, fixFailed: null, held: false };

/** Whether `p`'s stopped agents can be started: undefined while that is being asked. */
export function canStart(p: Project): boolean | undefined {
  if (browserGuest) return false;
  if (!offers.has(p.id)) {
    offers.set(p.id, undefined);
    void call<boolean>("agents_can_start", { id: p.id }).then((can) => can === true, () => false).then((can) => {
      // They came back, or went down again, meanwhile.
      if (!offers.has(p.id)) return;
      offers.set(p.id, can);
      render();
    });
  }
  return offers.get(p.id);
}

/** Forgets what was asked and pressed for each project whose agents run again. */
export function forgetStarted() {
  for (const id of new Set([...offers.keys(), ...presses.keys()])) {
    const st = state.status.get(id);
    if (st === "loading" || restartOf(st)) continue;
    offers.delete(id);
    const press = presses.get(id);
    if (press && !press.doing && !press.held) presses.delete(id);
  }
}

async function start(p: Project) {
  if (presses.get(p.id)?.doing) return;
  presses.set(p.id, { ...none, doing: "start" });
  render();
  let next: Press;
  try {
    const r = await call<Pressed>("start_agents", { id: p.id });
    next = { ...none, problem: startProblem(r, isRemote(p.kitchen.host) ? p.kitchen.host : null), held: r.held };
  } catch (e) {
    next = { ...none, problem: { says: "Yoke couldn't start these agents.", fix: null, details: (e as UiError).message ?? String(e) } };
  }
  presses.set(p.id, next);
  const ended = next.problem?.says ?? (next.held ? HELD : `${p.name}'s agents are back.`);
  // Loaded here: it reads the app as it loads, and this module also loads before the app has.
  void import("./listenButton").then(({ say }) => say(ended));
  // Back or not, the status says how they stand now.
  await refreshProject(p.id);
}

async function fix(p: Project, what: Fix) {
  const press = presses.get(p.id);
  if (!press || press.doing) return;
  if (what === "update") return openSettingsSection("Updates");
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

/** The words and buttons that start `p`'s agents. The cause's own fix is the main button. */
export function startParts(p: Project, place: string): { words: HTMLElement[]; acts: HTMLElement[] } {
  const { doing, problem, fixFailed } = presses.get(p.id) ?? none;
  const act = (what: "start" | Fix, label: string, main: boolean, run: () => void) => {
    const b = withContext(focusKeyed(button(label, run, main ? "btn primary" : "btn"), `restart-${what === "start" ? "start" : "fix"}:${place}:${p.id}`, `restart-start:${place}:${p.id}`), controlContext(`${label}, for ${p.name}'s agents`, p));
    b.disabled = doing !== null;
    return b;
  };
  const cause = problem?.fix ?? null;
  return {
    words: [
      ...(problem ? [h("p", { class: "restart-problem" }, ...withSettingsLinks(problem.says))] : []),
      ...(fixFailed ? [h("p", { class: "restart-problem" }, fixFailed)] : []),
    ],
    acts: [
      ...(cause ? [act(cause, doing === "claude" ? "Installing Claude Code…" : FIX_LABELS[cause], true, () => void fix(p, cause))] : []),
      act("start", doing === "start" ? "Starting…" : problem ? "Try again" : "Start agents", !cause, () => void start(p)),
    ],
  };
}

export const HELD = "These agents are back, but the work that was waiting for them hasn't been handed out.";

/** Above the chat of a project whose agents are back without the work that waited; null otherwise. */
export function heldNote(p: Project): HTMLElement | null {
  const press = presses.get(p.id);
  if (!press?.held) return null;
  return h("div", { class: "restart-chat" }, h("div", { class: "note restart-off" }, h("p", {}, HELD),
    withContext(focusKeyed(button("Hand it out", () => void start(p), "btn primary"), `restart-held:${p.id}`), controlContext(`Hand ${p.name}'s agents the work that was waiting`, p))));
}
