import { call, render, state, statusWriter } from "../app";
import { agentName } from "../agentLogic";
import { agents } from "../agents";
import { askAgain, chat, isAskingAgain, threadTurns } from "../chat";
import { firstWait, FIRST_WAIT_MS, notUp, startNote, type Claude, type Fix, type StartNote } from "../conciergeStartLogic";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import { isGuestIn } from "../role";
import type { KitchenStatus, Project, UiError } from "../logic";
import type { Turn } from "../thread";
import { startSetup, type Step } from "../setup";
import { connectionsRunning } from "../stopSignal";
import { kitchenDetails } from "./kitchenRestart";
import { openLive } from "./liveView";

/** How often a project whose Concierge isn't up, or whose Claude sign-in is open, is looked at again. */
const LOOK_MS = 3_000;
/** How long before the note may have to say why, Yoke starts to look at Claude, which takes seconds. */
const AHEAD_MS = 20_000;
/** How long what Yoke found of Claude counts, unless a sign-in is under way. */
const CLAUDE_FRESH_MS = 30_000;
/** A sign-in left alone this long is no longer waited for. */
const SIGN_IN_WAIT_MS = 15 * 60_000;

interface Watch {
  since: number | null;
  restarting: boolean;
  /** Why the last press didn't work. */
  error: string | null;
  signingIn: number | null;
  /** A failed start again left its swarm closed. */
  closed: boolean;
}
const watches = new Map<string, Watch>();
let claude: { is: Claude; at: number; asking: boolean } = { is: null, at: 0, asking: false };
let timer: ReturnType<typeof setTimeout> | null = null;

/** When a project's Concierge was last started again: a message sent before it waits from then. */
const startedAt = new Map<string, number>();

const LABEL: Record<Fix, string> = { sign_in: "Sign in to Claude", setup: "Open setup", start: "Start it again", look: "See its screen", ask: "Ask again" };

const waiting = (p: Project) => firstWait(chat.threads.get(p.id) ?? [], threadTurns(p.id), p.id);

/** Whether the Concierge of `p` has written nothing yet: the note above the chat tells of the wait for
 *  its first answer, so no message counts Yoke's tries. */
export const firstAnswerDue = (p: Project): boolean => chat.threads.has(p.id) && waiting(p) !== undefined;

/** Whether `p`'s swarm is down because Yoke is starting its Concierge again, or couldn't. */
export const startingAgain = (p: Project): boolean => { const w = watches.get(p.id); return !!w && (w.restarting || w.closed); };

function claudeFrom(steps: Step[]): Claude {
  const step = (id: string) => steps.find((s) => s.id === id);
  if (step("claude")?.done === false) return "missing";
  const signIn = step("sign_in");
  if (!signIn) return "unknown";
  return signIn.done ? "ready" : /^couldn't check/.test(signIn.detail) ? "unknown" : "signed_out";
}

async function lookAtClaude() {
  if (claude.asking) return;
  claude = { ...claude, asking: true };
  const is = await call<Step[]>("setup_status").then(claudeFrom, (): Claude => "unknown");
  claude = { is, at: Date.now(), asking: false };
  render();
}

/** Looks again in a while at a project whose note is up, and goes on once a sign-in is done. */
function lookLater(p: Project) {
  timer ??= setTimeout(async () => {
    timer = null;
    if (state.selected !== p.id || !connectionsRunning()) return;
    const w = watches.get(p.id);
    if (w?.signingIn) {
      if (Date.now() - w.signingIn > SIGN_IN_WAIT_MS) w.signingIn = null;
      else await lookAtClaude();
      if (w.signingIn && claude.is === "ready") {
        w.signingIn = null;
        if (w.closed || notUp(state.status.get(p.id))) void startAgain(p, w);
      }
    }
    if (!w?.restarting) {
      const write = statusWriter(p.id);
      await call<KitchenStatus>("kitchen_status", { id: p.id }).then(write, (e) => write(e as UiError));
    }
    render();
  }, LOOK_MS);
}

async function startAgain(p: Project, w: Watch) {
  if (w.restarting) return;
  Object.assign(w, { restarting: true, error: null });
  render();
  try {
    await call("concierge_start_again", { id: p.id });
    // Its wait begins again.
    w.since = Date.now();
    startedAt.set(p.id, w.since);
  } catch (e) {
    w.error = (e as UiError).message;
    // Signed out since is the usual reason, so what Yoke last found of Claude no longer counts.
    claude.at = 0;
  }
  const write = statusWriter(p.id);
  await call<KitchenStatus>("kitchen_status", { id: p.id }).then(write, (e) => write(e as UiError));
  const st = state.status.get(p.id);
  w.closed = !!w.error && !!st && st !== "loading" && "kind" in st && st.kind === "not_running";
  w.restarting = false;
  render();
}

async function press(p: Project, fix: Fix, w: Watch) {
  if (fix === "start") return startAgain(p, w);
  if (fix === "look") return openLive(p, "sous");
  if (fix === "setup") return startSetup();
  if (fix === "ask") {
    const t = waiting(p);
    return t ? askAgain(p, t) : undefined;
  }
  w.error = null;
  try {
    await call("setup_install", { step: "sign_in" });
    w.signingIn = Date.now();
  } catch (e) {
    w.error = (e as UiError).message ?? String(e);
  }
  render();
}

/** What a new project's chat says of its Concierge now, null when nothing. */
function noteNow(p: Project): { note: StartNote; asked: Turn | null; w: Watch } | null {
  const asked = chat.threads.has(p.id) ? waiting(p) : undefined;
  if (asked === undefined || !connectionsRunning()) return null;
  const w = watches.get(p.id) ?? { since: null, restarting: false, error: null, signingIn: null, closed: false };
  watches.set(p.id, w);
  const now = Date.now();
  const status = state.status.get(p.id);
  const sous = status && status !== "loading" && "agents" in status ? status.agents.find((a) => a.role === "sous") : undefined;
  if (w.closed || notUp(status)) w.since ??= now;
  else if (sous) w.since = null;
  const from = asked ? Math.max(asked.at, startedAt.get(p.id) ?? 0) : null;
  const here = checksClaude(p);
  const name = sous ? agentName(p, sous, agents.aliases[p.id]) : "Concierge";
  const note = startNote({ name, status, since: w.since, asked: from, now, claude: here ? claude.is : "unknown", host: !isGuestIn(p.id), signingIn: !!w.signingIn, restarting: w.restarting, closed: w.closed });
  return note && { note, asked, w };
}

/** Whether the project's Claude is this Mac's, whose sign-in Yoke can check and open. */
const checksClaude = (p: Project) => !isGuestIn(p.id) && p.kitchen.host === "local";

/** Whether the note above the chat already says why the first message has no answer. */
export const saysWhy = (p: Project): boolean => noteNow(p)?.note.state === "stuck";

/** Looks at the project again while its first answer is due, and at Claude in time for the note to
 *  say whether that is why. */
function follow(p: Project) {
  const asked = chat.threads.has(p.id) ? waiting(p) : undefined;
  const status = state.status.get(p.id);
  if (asked === undefined) watches.delete(p.id);
  if (asked === undefined || isGuestIn(p.id) || !connectionsRunning()) return;
  const w = watches.get(p.id);
  const down = !!w?.closed || notUp(status);
  if (!down && !asked && !w?.signingIn) return;
  lookLater(p);
  const from = Math.min(asked ? Math.max(asked.at, startedAt.get(p.id) ?? 0) : Infinity, w?.since ?? Infinity);
  const ended = !!w?.closed || (status && status !== "loading" && "agents" in status && status.agents.some((a) => a.role === "sous" && a.state === "exited"));
  if (checksClaude(p) && (ended || Date.now() - from > FIRST_WAIT_MS - AHEAD_MS) && Date.now() - claude.at > CLAUDE_FRESH_MS) void lookAtClaude();
}

/** Above the chat of a new project: that its Concierge is getting ready, or why there is no answer
 *  yet, with the one press that fixes it. Null once the Concierge has written anything. */
export function conciergeStart(p: Project): HTMLElement | null {
  const now = noteNow(p);
  follow(p);
  if (!now) return null;
  const { note, asked, w } = now;
  const fix = note.fix;
  const act = fix ? withContext(focusKeyed(button(fix === "sign_in" && w.signingIn ? "Open the sign-in again" : LABEL[fix], () => void press(p, fix, w), "btn primary"), `concierge-start:${p.id}`), controlContext(`${LABEL[fix]}, for ${p.name}'s Concierge`, p)) : null;
  if (fix === "ask" && asked && act) (act as HTMLButtonElement).disabled = isAskingAgain(asked.id);
  return h("div", { class: `concierge-start ${note.state}`, role: "status" },
    h("div", { class: "concierge-start-says" },
      h("p", {}, note.says),
      w.error && note.state === "stuck" ? h("p", { class: "concierge-start-error" }, w.error) : null,
      note.details ? kitchenDetails(`start:${p.id}`, note.details) : null),
    act);
}
