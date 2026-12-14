import { button, h } from "../dom";
import { AI_OFF_NOTICE, CREDITS_UNREADABLE_NOTICE, NO_CREDITS_NOTICE } from "../aiSettings";

type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** What the core's tts_charge answers for one start of playback. */
type Charge = { status: "ok"; balance_units: number } | { status: "ai_off" } | { status: "no_credits" } | { status: "unavailable" } | { status: "superseded" };

/** Shown when a charged reply fails to play; a stopped playback is not refunded. */
export const PLAY_FAILED_NOTICE = "Couldn't read this reply aloud.";

/** Replies whose start is being charged, so a second press can't charge twice. */
const starting = new Set<string>();

/** A started reply either played, or didn't and says why; `settings` offers Open Settings. */
export type Started = { played: true } | { played: false; notice?: string; settings?: boolean };

/** The length the relay charges for: spoken characters as Unicode code points. */
export function spokenLength(paragraphs: string[]): number {
  return paragraphs.reduce((n, p) => n + [...p].length, 0);
}

function refusal(charge: Charge | null, error?: unknown): Started {
  if (charge?.status === "no_credits") return { played: false, notice: NO_CREDITS_NOTICE, settings: true };
  if (charge?.status === "ai_off") return { played: false, notice: AI_OFF_NOTICE, settings: true };
  const stopped = error as { kind?: unknown; message?: unknown } | undefined;
  if (stopped?.kind === "stopped" && typeof stopped.message === "string") return { played: false, notice: stopped.message, settings: false };
  return { played: false, notice: CREDITS_UNREADABLE_NOTICE, settings: false };
}

/** Start one playback of a reply: charge for all of its spoken text once, then speak its
 * paragraphs. Nothing is spoken unless the charge succeeded; the core refuses it anyway. */
export async function startReply(
  call: Call,
  replyKey: string,
  paragraphs: string[],
  speak: (paragraphs: string[]) => Promise<void>,
): Promise<Started> {
  const chars = spokenLength(paragraphs);
  if (chars === 0 || starting.has(replyKey)) return { played: false };
  starting.add(replyKey);
  let charge: Charge;
  try {
    charge = await call<Charge>("tts_charge", { replyKey, chars });
  } catch (error) {
    return refusal(null, error);
  } finally {
    starting.delete(replyKey);
  }
  // A stop or a newer start came while this one was being charged.
  if (charge?.status === "superseded") return { played: false };
  if (charge?.status !== "ok") return refusal(charge);
  try {
    await speak(paragraphs);
  } catch {
    return { played: false, notice: PLAY_FAILED_NOTICE, settings: false };
  }
  return { played: true };
}

/** The notice a refused start shows beside the reply, like Memory's. */
export function playbackNotice(started: Started, openSettings: () => void): HTMLElement | null {
  if (started.played || !started.notice) return null;
  return h("div", { class: "mem-notice", role: "status" }, h("span", {}, started.notice),
    ...(started.settings ? [button("Open Settings", openSettings, "primary")] : []));
}
