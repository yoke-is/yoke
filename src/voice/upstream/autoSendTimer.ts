// Copied from try-sparkle/sparkle @ 787cec14f52b7cc1556b948ac0055a43765f1f20
// Original paths: apps/desktop/src/voice/autoSendTimer.ts and (the threshold floor) sendMode.ts
// Licensed under the Apache License, Version 2.0: see LICENSES/Apache-2.0.txt and NOTICE-sparkle
// at the repository root. "Sparkle" is a trademark of its owners; Yoke does not use it.
// Modified for Yoke: trimmed to the parts Yoke uses (no restart, no announcements), the
// threshold floor moved in from sendMode.ts, and comments rewritten. The pause (pausedAt,
// clockAt, pauseCountdown, resumeCountdown) is from drodio/sparkle @ 6fe7be4d.

// The Speak-mode auto-send countdown: a MOVING THRESHOLD, not a fixed delay.
//
// Elapsed silence ACCUMULATES. Each new transcript chunk recomputes the confidence tier, which
// changes the threshold the elapsed time is measured against; the clock itself is never reset by
// a chunk. Resetting it (a fresh `setTimeout` per chunk) would push the deadline out several times
// a second while words arrive, so the send would never fire.
//
// So `silenceStartedAt` is written once per stretch of silence, by `noteSpeechEnd`; a transcript
// only writes `tier`; `remainingMs` is a pure function of the two. Only new speech
// (`noteSpeechResumed`) stops the clock. A late transcript of words already spoken moves the
// threshold and leaves the clock alone, which errs toward waiting longer.
//
// Pure apart from `now`, which every caller passes in.

import { confidence, thresholdMs, CONFIDENCE_THRESHOLD_MS, type Confidence } from "./confidence";

export type { Confidence };

/** No countdown runs shorter than this: below a second it is a flicker, not a chance to stop it. */
export const SWEEP_FLOOR_MS = 1_000;

/** The ladder's threshold for a tier, never below {@link SWEEP_FLOOR_MS}. */
export function sweepThresholdMs(tier: Confidence): number {
  return Math.max(SWEEP_FLOOR_MS, thresholdMs(tier));
}

/**
 * The floor for a draft the user typed into that doesn't end on a sentence mark: it waits at
 * least the `normal` rung. A draft ending in . ? or ! sends on its own 3 s, typed into or not.
 * A floor, not a replacement: a draft ending in "send it to" still waits its own threshold.
 */
const TYPED_EDIT_MIN_THRESHOLD_MS = CONFIDENCE_THRESHOLD_MS.normal;

/** The threshold a countdown runs against: the one place the floors are applied. */
function settleThresholdMs(tier: Confidence, handEdited: boolean): number {
  const base = sweepThresholdMs(tier);
  return handEdited && tier !== "high" ? Math.max(base, TYPED_EDIT_MIN_THRESHOLD_MS) : base;
}

/**
 * The visible wait before firing when a new chunk drops the threshold below the silence already
 * elapsed. Without it the countdown would vanish between two frames and send with no warning.
 */
export const THRESHOLD_DROP_GRACE_MS = 600;

/**
 * How long a countdown may sit un-advanced before it refuses to fire on its own: after the app
 * was suspended or the Mac slept, the elapsed time was measured while nobody was watching.
 * See {@link staleBoundMs} for the bound actually used.
 */
export const AUTO_SEND_STALE_MS = 30_000;

/** Slack past a countdown's own deadline before staleness can claim it (ten 100 ms ticks). */
export const STALE_DEADLINE_GRACE_MS = 1_000;

/**
 * The elapsed silence at which a countdown is stale: {@link AUTO_SEND_STALE_MS}, or for a tier whose
 * threshold reaches that far, its own deadline plus {@link STALE_DEADLINE_GRACE_MS}.
 *
 * A flat 30 s would stop a 30 s tier from ever firing. Deadline-plus-30 s would give the least
 * confident tier the widest unwatched window, so a half-sentence could send on wake. The flat floor
 * also covers a late chunk that drops the threshold far below a legitimately long elapsed time.
 */
export function staleBoundMs(state: AutoSendState): number {
  return Math.max(AUTO_SEND_STALE_MS, thresholdFor(state) + STALE_DEADLINE_GRACE_MS);
}

export type AutoSendPhase =
  /** Not in Speak with auto-send on: nothing will send. */
  | "disarmed"
  /** Armed; speech is in progress or the box is empty. No clock runs. */
  | "listening"
  /** Speech ended and silence is accumulating toward the threshold. */
  | "counting";

export interface AutoSendState {
  phase: AutoSendPhase;
  /** The draft being judged; "" when there is nothing to send. */
  transcript: string;
  /** The tier `transcript` earns (`verylow` when empty). */
  tier: Confidence;
  /** When the current silence began; null while speaking. Written only by {@link noteSpeechEnd}. */
  silenceStartedAt: number | null;
  /**
   * When a threshold drop left the deadline behind the elapsed silence: the instant the
   * {@link THRESHOLD_DROP_GRACE_MS} window closes. Absolute, so a second drop can't extend it.
   */
  fireNoEarlierThan: number | null;
  /** When the clock was frozen by the user working in the box; null while it runs. Every reader
   *  of elapsed time measures at {@link clockAt}, so nothing drains or goes stale while paused. */
  pausedAt: number | null;
  /** The user typed into this draft; it keeps the typed-edit floor until the draft is sent. */
  handEdited: boolean;
}

/** The instant the clock reads: frozen while paused, `now` otherwise. */
function clockAt(state: AutoSendState, now: number): number {
  return state.pausedAt ?? now;
}

/** The threshold this state is measured against; every reader goes through here. */
export function thresholdFor(state: AutoSendState): number {
  return settleThresholdMs(state.tier, state.handEdited);
}

export function initialState(): AutoSendState {
  return {
    phase: "disarmed",
    transcript: "",
    tier: "verylow",
    silenceStartedAt: null,
    fireNoEarlierThan: null,
    pausedAt: null,
    handEdited: false,
  };
}

/** Arm (`listening`) or disarm. Disarming clears the clocks but keeps the draft and its floor. */
export function setArmed(state: AutoSendState, armed: boolean): AutoSendState {
  if (!armed)
    return {
      ...initialState(),
      transcript: state.transcript,
      tier: state.tier,
      handEdited: state.handEdited,
    };
  if (state.phase !== "disarmed") return state;
  return { ...state, phase: "listening", silenceStartedAt: null, fireNoEarlierThan: null };
}

/**
 * A new transcript: recompute the tier and nothing else about the clock. Opens the drop grace when
 * the new threshold is already behind the elapsed silence, and closes it when it no longer is.
 */
export function noteTranscript(
  state: AutoSendState,
  transcript: string,
  now: number,
): AutoSendState {
  if (state.phase === "disarmed") return { ...state, transcript, tier: confidence(transcript) };
  const tier = confidence(transcript);
  const next: AutoSendState = { ...state, transcript, tier };
  if (next.silenceStartedAt === null) return next;
  const elapsed = clockAt(next, now) - next.silenceStartedAt;
  if (elapsed < settleThresholdMs(tier, next.handEdited)) next.fireNoEarlierThan = null;
  else if (state.fireNoEarlierThan === null) next.fireNoEarlierThan = now + THRESHOLD_DROP_GRACE_MS;
  return next;
}

/**
 * The speaker stopped: start the clock. Idempotent within one silence, so two end-of-speech
 * signals for the same pause don't push the deadline out. Nothing to count for an empty draft.
 */
export function noteSpeechEnd(state: AutoSendState, now: number): AutoSendState {
  if (state.phase === "disarmed") return state;
  if (state.transcript.trim() === "") return state;
  if (state.silenceStartedAt !== null) return state;
  return { ...state, phase: "counting", silenceStartedAt: now };
}

/**
 * The user spoke again (or the box was emptied): stop counting without sending, stay armed. The
 * next speech end starts a fresh silence rather than inheriting this one.
 */
export function noteSpeechResumed(state: AutoSendState): AutoSendState {
  if (state.phase !== "counting") return state;
  return { ...state, phase: "listening", silenceStartedAt: null, fireNoEarlierThan: null };
}

/** Silence accumulated so far, or 0 when no clock runs. */
export function elapsedMs(state: AutoSendState, now: number): number {
  if (state.silenceStartedAt === null) return 0;
  return Math.max(0, clockAt(state, now) - state.silenceStartedAt);
}

/**
 * The user is working in the box: freeze the clock without cancelling it. Idempotent, so a
 * second gesture can't move the freeze later and hand back silence counted in between.
 */
export function pauseCountdown(state: AutoSendState, now: number): AutoSendState {
  if (state.pausedAt !== null) return state;
  return { ...state, pausedAt: now };
}

/**
 * Unfreeze. A running countdown restarts from a full threshold rather than where it stopped:
 * the draft changed while it was frozen, and a send the instant the user stops typing would be
 * a surprise.
 */
export function resumeCountdown(state: AutoSendState, now: number): AutoSendState {
  if (state.pausedAt === null) return state;
  if (state.phase !== "counting" || state.silenceStartedAt === null) {
    return { ...state, pausedAt: null };
  }
  return { ...state, pausedAt: null, silenceStartedAt: now, fireNoEarlierThan: null };
}

/** The user typed into the draft: floor its threshold until it is sent. Starts no clock. */
export function noteHandEdit(state: AutoSendState): AutoSendState {
  if (state.handEdited) return state;
  return { ...state, handEdited: true };
}

/** Time until the send fires, floored at 0; `Infinity` when nothing is counting. */
export function remainingMs(state: AutoSendState, now: number): number {
  if (state.phase !== "counting" || state.silenceStartedAt === null) return Infinity;
  const at = clockAt(state, now);
  const byThreshold = state.silenceStartedAt + thresholdFor(state) - at;
  const byGrace = state.fireNoEarlierThan === null ? -Infinity : state.fireNoEarlierThan - at;
  // The grace can only delay a send, never bring it forward.
  return Math.max(0, Math.max(byThreshold, byGrace));
}

/** The share of the countdown still to run, in [0, 1], measured against the current threshold. */
export function remainingFraction(state: AutoSendState, now: number): number {
  if (state.phase !== "counting" || state.silenceStartedAt === null) return 1;
  const total = thresholdFor(state);
  if (total <= 0) return 0;
  const left = Math.max(0, state.silenceStartedAt + total - clockAt(state, now));
  return Math.min(1, left / total);
}

export type AutoSendDecision =
  | { action: "wait"; state: AutoSendState }
  /** Send `text` now; the state is back to `listening` with the draft cleared. */
  | { action: "fire"; state: AutoSendState; text: string }
  /** The countdown went stale and was abandoned without sending. */
  | { action: "stale"; state: AutoSendState };

/**
 * Advance to `now` and say what to do; the caller sends. Staleness is checked before firing,
 * because an overdue countdown may mean the Mac slept, not that the user watched it run out.
 */
export function evaluate(state: AutoSendState, now: number): AutoSendDecision {
  if (state.phase !== "counting" || state.silenceStartedAt === null) {
    return { action: "wait", state };
  }
  if (state.pausedAt !== null) return { action: "wait", state };
  // The draft was emptied mid-countdown: never send an empty message.
  if (state.transcript.trim() === "") {
    return {
      action: "wait",
      state: { ...state, phase: "listening", silenceStartedAt: null, fireNoEarlierThan: null },
    };
  }
  if (elapsedMs(state, now) >= staleBoundMs(state)) {
    return {
      action: "stale",
      state: { ...state, phase: "listening", silenceStartedAt: null, fireNoEarlierThan: null },
    };
  }
  if (remainingMs(state, now) > 0) return { action: "wait", state };
  return {
    action: "fire",
    text: state.transcript.trim(),
    state: {
      ...state,
      phase: "listening",
      transcript: "",
      tier: confidence(""),
      silenceStartedAt: null,
      fireNoEarlierThan: null,
      handEdited: false,
    },
  };
}

/** The user sent by hand: cancel the countdown and clear the draft. A manual send always wins. */
export function noteManualSend(state: AutoSendState): AutoSendState {
  if (state.phase === "disarmed") return state;
  return {
    ...state,
    phase: "listening",
    transcript: "",
    tier: confidence(""),
    silenceStartedAt: null,
    fireNoEarlierThan: null,
    handEdited: false,
  };
}
