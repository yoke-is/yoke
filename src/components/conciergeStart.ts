import { call, render, state, statusWriter } from "../app";
import { agentName } from "../agentLogic";
import { agents } from "../agents";
import { askAgain, chat, isAskingAgain, threadTurns } from "../chat";
import { firstWait, FIRST_WAIT_MS, notUp, startNote, type Claude, type Fix, type StartNote } from "../conciergeStartLogic";
import { controlContext, withContext } from "../context";
import { button, focusKeyed, h } from "../dom";
import { isGuestIn } from "../role";
import { peopleOnly, type KitchenStatus, type Project, type UiError } from "../logic";
import { pickupConfirmed, pickupUnsure, type Turn } from "../thread";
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
/** How long after a failed check of whether it can be started the next is asked for. */
const CHECK_AGAIN_MS = 10_000;

interface Watch {
  since: number | null;
  restarting: boolean;
  /** Why the last press didn't work, with the app's own words apart. */
  error: { says: string; details?: string; starting?: boolean } | null;
  signingIn: number | null;
  /** Whether Yoke can start it again safely there: null before that is asked, undefined until it answers. */
  canStart: boolean | "unchecked" | undefined | null;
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
export const firstAnswerDue = (p: Project): boolean => !peopleOnly(p, state.status.get(p.id)) && chat.threads.has(p.id) && waiting(p) !== undefined;

/** What a press that failed says: a refusal's own words, else `says`, with the error under Details. */
const failure = (e: unknown, says: string) => ((e as UiError).kind === "refused" ? { says: (e as UiError).message } : { says, details: (e as UiError).message ?? String(e) });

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
        if (notUp(state.status.get(p.id)) && w.canStart === true) void startAgain(p, w);
      }
    }
    if (!w?.restarting) {
      const write = statusWriter(p.id);
      await call<KitchenStatus>("kitchen_status", { id: p.id }).then(write, (e) => write(e as UiError));
    }
    render();
  }, LOOK_MS);
}

/** Asks whether Yoke can start `p`'s Concierge again safely. */
async function askCanStart(p: Project, w: Watch) {
  w.canStart = undefined;
  w.canStart = await call<boolean>("concierge_can_start", { id: p.id }).then((can) => can === true, () => "unchecked" as const);
  // The next look asks again.
  if (w.canStart === "unchecked") setTimeout(() => { if (w.canStart === "unchecked") w.canStart = null; }, CHECK_AGAIN_MS);
  render();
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
    w.error = { ...failure(e, "That didn't work. Try again, or write to us from Help."), starting: true };
    // Signed out since is the usual reason, so what Yoke last found of Claude no longer counts.
    claude.at = 0;
  }
  const write = statusWriter(p.id);
  await call<KitchenStatus>("kitchen_status", { id: p.id }).then(write, (e) => write(e as UiError));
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
    w.error = failure(e, "Yoke couldn't open the sign-in. Open Terminal and run claude to sign in.");
  }
  render();
}

/** What a new project's chat says of its Concierge now, null when nothing. */
function noteNow(p: Project): { note: StartNote; asked: Turn | null; w: Watch } | null {
  const asked = firstAnswerDue(p) ? waiting(p) : undefined;
  if (asked === undefined || !connectionsRunning()) return null;
  const w = watches.get(p.id) ?? { since: null, restarting: false, error: null, signingIn: null, canStart: null };
  watches.set(p.id, w);
  const now = Date.now();
  const status = state.status.get(p.id);
  const sous = status && status !== "loading" && "agents" in status ? status.agents.find((a) => a.role === "sous") : undefined;
  if (notUp(status)) w.since ??= now;
  else if (sous) {
    w.since = null;
    w.canStart = null;
    if (w.error?.starting) w.error = null;
  }
  const from = asked ? Math.max(asked.at, startedAt.get(p.id) ?? 0) : null;
  const here = checksClaude(p);
  const name = sous ? agentName(p, sous, agents.aliases[p.id]) : "Concierge";
  const events = chat.threads.get(p.id) ?? [];
  const note = startNote({ name, status, since: w.since, asked: from, now, claude: here ? claude.is : "unknown", host: !isGuestIn(p.id), signingIn: !!w.signingIn, canStart: w.canStart ?? undefined, restarting: w.restarting, taken: !!asked && (pickupConfirmed(events, asked.id) || pickupUnsure(events, asked.id)) });
  // Why the sign-in didn't open is over once Claude is signed in.
  if (w.error && !w.error.starting && note?.fix !== "sign_in") w.error = null;
  if (note?.fix === "ask" && waitsForHandOut(p)) return null;
  return note && { note, asked, w };
}

/** Whether the project's Claude is this Mac's, whose sign-in Yoke can check and open. */
const checksClaude = (p: Project) => !isGuestIn(p.id) && p.kitchen.host === "local";

/** Whether `p`'s work waits for the person's Hand it out, so that asking again would do nothing. */
function waitsForHandOut(p: Project): boolean {
  const status = state.status.get(p.id);
  return !!status && status !== "loading" && "agents" in status && !!status.awaiting_release;
}

/** Whether what is above the chat already says why the first message has no answer. */
export const saysWhy = (p: Project): boolean => waitsForHandOut(p) || noteNow(p)?.note.state === "stuck";

/** Looks at the project again while its first answer is due, and at Claude in time for the note to
 *  say whether that is why. */
function follow(p: Project) {
  const asked = firstAnswerDue(p) ? waiting(p) : undefined;
  const status = state.status.get(p.id);
  if (asked === undefined) watches.delete(p.id);
  if (asked === undefined || isGuestIn(p.id) || !connectionsRunning()) return;
  const w = watches.get(p.id);
  const down = notUp(status);
  if (!down && !asked && !w?.signingIn) return;
  lookLater(p);
  if (w && down && w.canStart === null && !(status && status !== "loading" && "kind" in status && status.kind === "preparing")) void askCanStart(p, w);
  const from = Math.min(asked ? Math.max(asked.at, startedAt.get(p.id) ?? 0) : Infinity, w?.since ?? Infinity);
  const ended = !!status && status !== "loading" && ("kind" in status ? status.kind === "concierge_down" : status.agents.some((a) => a.role === "sous" && a.state === "exited"));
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
      w.error && note.state === "stuck" ? h("p", { class: "concierge-start-error" }, w.error.says) : null,
      w.error?.details && note.state === "stuck" ? kitchenDetails(`start-error:${p.id}`, w.error.details) : note.details ? kitchenDetails(`start:${p.id}`, note.details) : null),
    act);
}
