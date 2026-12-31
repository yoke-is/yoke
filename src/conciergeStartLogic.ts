import { blockReason, heldAtPrompt, heldAtStart, inYokeWords } from "./agentLogic";
import type { AgentState, KitchenStatus, UiError } from "./logic";
import type { ChatEvent, Turn } from "./thread";

/** How long a new project's Concierge, or its first answer, may take before the chat says why. */
export const FIRST_WAIT_MS = 60_000;

/** What Yoke found of Claude on this Mac: null until it has looked, "unknown" when it can't tell. */
export type Claude = "ready" | "signed_out" | "missing" | "unknown" | null;

/** What the button does: open Claude's sign-in, go back to setup, start the Concierge again, show
 *  its screen, or ask again for the answer. */
export type Fix = "sign_in" | "setup" | "start" | "look" | "ask";

export interface StartNote {
  state: "getting" | "stuck";
  says: string;
  fix?: Fix;
  details?: string;
}

/** The oldest message to the Concierge of project `id` still waiting, while it has never written
 *  anything here; null when nothing waits, undefined once it has written. */
export function firstWait(events: readonly ChatEvent[], turns: readonly Turn[], id: string): Turn | null | undefined {
  if (events.some((e) => e.type === "posted" && e.by_concierge)) return undefined;
  const asks = turns.filter((t) => t.to === id && !t.cook && !t.bot);
  if (asks.some((t) => t.answered || t.replies.length)) return undefined;
  return asks.filter((t) => !t.cancelled && !t.notSent && !t.sending).sort((a, b) => a.at - b.at)[0] ?? null;
}

const lead = (st: KitchenStatus | UiError | "loading" | undefined): AgentState | undefined =>
  st && st !== "loading" && "agents" in st ? st.agents.find((a) => a.role === "sous") : undefined;

/** Whether its swarm is down because starting the Concierge again couldn't reopen it. */
const startLeftDown = (st: KitchenStatus | UiError | "loading" | undefined): boolean => !!st && st !== "loading" && "kind" in st && st.kind === "concierge_down";

/** Whether a project's Concierge hasn't come up: still starting, stuck at its start, or its program
 *  ended. One waiting at a prompt is up. False when its status isn't known. */
export function notUp(st: KitchenStatus | UiError | "loading" | undefined): boolean {
  if (st && st !== "loading" && "kind" in st) return st.kind === "preparing" || startLeftDown(st);
  const a = lead(st);
  return !!a && (["starting", "exited"].includes(a.state) || heldAtStart(a));
}

/** What to do where Yoke can't start it again safely, so there is no button. */
const CANT_START = " This version of Yoke can't start it again safely yet. File a ticket from Help to get it started.";
const AT_PROMPT = " It may be waiting at a one-time prompt: open its screen from Agents and answer it. If there is none, file a ticket from Help to get it started.";
const UNCHECKED = " Yoke couldn't check whether it can start it again. It will check again in a few seconds.";

/** What the chat says of a new project's Concierge: that it is getting ready, or, a minute on, why
 *  there is still no answer and what fixes it. Null when there is nothing to say.
 *  `since`: when it was first seen not up. `asked`: when the first message still waiting was sent.
 *  `claude` null is Yoke still looking, so a closed program isn't explained yet.
 *  `restarting`: the person pressed to start it again, and that is under way. */
export function startNote(f: {
  name: string;
  status: KitchenStatus | UiError | "loading" | undefined;
  since: number | null;
  asked: number | null;
  now: number;
  claude: Claude;
  host: boolean;
  signingIn?: boolean;
  restarting?: boolean;
  /** Whether Yoke can start it again safely there: undefined while that is being asked, "unchecked" when
   *  asking failed. */
  canStart?: boolean | "unchecked";
  /** The first message reached the Concierge, or may have. */
  taken?: boolean;
}): StartNote | null {
  // Without a name of its own it is "the Concierge".
  const [Name, name] = f.name === "Concierge" ? ["The Concierge", "the Concierge"] : [f.name, f.name];
  const kept = f.asked === null ? "You can write to it now: your message is kept until it can answer." : "Your message is saved, and it answers as soon as it's ready.";
  const getting: StartNote = { state: "getting", says: `${Name} is getting ready. Claude is starting in this project's folder. ${kept}` };
  if (f.restarting) return getting;
  const closed = startLeftDown(f.status);
  const down = notUp(f.status);
  const a = lead(f.status);
  if (!down && (!a || f.asked === null)) return null;
  const from = Math.min(f.asked ?? Infinity, down ? f.since ?? f.now : Infinity);
  const ended = closed || a?.state === "exited";
  if (f.now - from < FIRST_WAIT_MS && !(ended && f.claude)) return down ? getting : null;
  if (!f.host) return down ? { state: "stuck", says: `${Name} hasn't started yet. The project's owner can start it from their Yoke.${f.asked === null ? "" : " Your message is saved."}` } : null;
  const saved = f.asked === null ? "" : " Your message is saved.";
  if (f.claude === "signed_out") {
    return f.signingIn
      ? { state: "stuck", says: `Finish signing in to Claude in the Terminal window.${down && f.canStart !== true ? "" : ` ${Name} goes on by itself after that.`}${saved}`, fix: "sign_in" }
      : { state: "stuck", says: `Claude isn't signed in on this Mac, so ${name} can't answer.${saved}`, fix: "sign_in" };
  }
  if (f.claude === "missing") return { state: "stuck", says: `Claude Code isn't on this Mac any more, so ${name} can't start.${saved}`, fix: "setup" };
  if (down) {
    if (!closed && (!a || a.state === "starting")) return { state: "stuck", says: `${Name} is taking longer than a minute to start.${saved}`, ...(a ? { fix: "look" as const } : {}) };
    const details = a ? inYokeWords(blockReason(a)) : "";
    const why = closed ? "Yoke tried to start it again, and couldn't." : ended ? "Its program closed before it could answer." : "Claude opened, but never said it was ready.";
    const instead = f.canStart === false ? (closed || ended ? CANT_START : AT_PROMPT) : f.canStart === "unchecked" ? UNCHECKED : "";
    return { state: "stuck", says: `${Name} didn't start. ${why}${saved}${instead}`, ...(f.canStart === true ? { fix: "start" as const } : {}), ...(details ? { details } : {}) };
  }
  if (a!.blocked) {
    const details = inYokeWords(blockReason(a!));
    return heldAtPrompt(a!)
      ? { state: "stuck", says: `${Name} is up, but waits at a prompt on its screen.${saved}`, fix: "look" }
      : { state: "stuck", says: `${Name} is up, but isn't taking messages right now.${saved}`, fix: "look", ...(details ? { details } : {}) };
  }
  if (a!.paused) return { state: "stuck", says: `${Name} can't answer right now: Claude stopped it, as it does at a usage limit.${saved}`, fix: "look", details: inYokeWords(a!.paused) };
  if (a!.state === "busy") return { state: "stuck", says: `${Name} is up and working, but hasn't answered yet.${saved}`, fix: "look" };
  return { state: "stuck", says: f.taken ? `${Name} is up, but hasn't answered yet.` : `${Name} is up, but hasn't taken your message yet.${saved}`, fix: "ask" };
}
