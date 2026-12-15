import { button, h } from "../dom";
import { AI_OFF_NOTICE, CREDITS_UNREADABLE_NOTICE, NO_CREDITS_NOTICE } from "../aiSettings";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** What the core's tts_charge answers for one start of playback. */
type Charge = { status: "ok"; balance_units: number } | { status: "ai_off" } | { status: "no_credits" } | { status: "unavailable" } | { status: "too_long" };

/** Shown when the speech engine fails on a reply that was already charged. */
export const PLAY_FAILED_NOTICE = "Couldn't read this reply aloud.";

/** Shown for a reply longer than one charge may cover. */
export const TOO_LONG_NOTICE = "This reply is too long to read aloud.";

/** Replies being charged or played, so a second press can't charge twice. */
const starting = new Set<string>();

/** A started reply either played, or didn't and says why; `settings` offers Open Settings. No
 * notice means there was nothing to do: an empty reply, or a press while it was already starting
 * or playing. */
export type Started = { played: true } | { played: false; notice?: string; settings?: boolean };

/** The length the relay charges for: spoken characters as Unicode code points. */
export function spokenLength(paragraphs: string[]): number {
  return paragraphs.reduce((n, p) => n + [...p].length, 0);
}

function refusal(charge: Charge | null, error?: unknown): Started {
  if (charge?.status === "no_credits") return { played: false, notice: NO_CREDITS_NOTICE, settings: true };
  if (charge?.status === "ai_off") return { played: false, notice: AI_OFF_NOTICE, settings: true };
  if (charge?.status === "too_long") return { played: false, notice: TOO_LONG_NOTICE, settings: false };
  const stopped = error as { kind?: unknown; message?: unknown } | undefined;
  if (stopped?.kind === "stopped" && typeof stopped.message === "string") return { played: false, notice: stopped.message, settings: false };
  return { played: false, notice: CREDITS_UNREADABLE_NOTICE, settings: false };
}

/** Start one playback of a reply: charge for all of its spoken text once, then speak its
 * paragraphs. Nothing is spoken unless the charge succeeded. */
export async function startReply(
  call: Call,
  replyKey: string,
  paragraphs: string[],
  speak: (paragraphs: string[]) => Promise<void>,
): Promise<Started> {
  const chars = spokenLength(paragraphs);
  if (chars === 0 || starting.has(replyKey)) return { played: false };
  starting.add(replyKey);
  try {
    let charge: Charge;
    try {
      charge = await call<Charge>("tts_charge", { replyKey, chars });
    } catch (error) {
      return refusal(null, error);
    }
    if (charge?.status !== "ok") return refusal(charge);
    try {
      await speak(paragraphs);
    } catch {
      return { played: false, notice: PLAY_FAILED_NOTICE, settings: false };
    }
    return { played: true };
  } finally {
    starting.delete(replyKey);
  }
}

/** The notice a refused start shows beside the reply, like Memory's. */
export function playbackNotice(started: Started, openSettings: () => void): HTMLElement | null {
  if (started.played || !started.notice) return null;
  return h("div", { class: "mem-notice", role: "status" }, h("span", {}, started.notice),
    ...(started.settings ? [button("Open Settings", openSettings, "primary")] : []));
}
