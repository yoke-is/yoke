// Adapted from try-sparkle/sparkle @ 787cec14f52b7cc1556b948ac0055a43765f1f20
// Original path: apps/desktop/src/voice/usePushToTalk.ts
// Licensed under the Apache License, Version 2.0: see LICENSES/Apache-2.0.txt and NOTICE-sparkle
// at the repository root. "Sparkle" is a trademark of its owners; Yoke does not use it.
// Modified for Yoke: a plain function over an EventTarget instead of a React hook, no
// terminal/inert handling and no hold-origin timing; comments shortened.

// Push to talk: hold the talk key (Fn unless Settings names another, see ./talkKey) anywhere in
// the window to talk; letting go starts the countdown to the send, and pressing it again stops that.
//
// Each talk key is also a chord modifier, so a hold is ABANDONED (stops, sends nothing) when:
// - another key goes down while it is held (⌘V, Fn←, ⌥E ...);
// - the pointer is pressed while it is held (⌘-click, context menu);
// - the window loses focus (⌘Tab never delivers the ⌘ keyup, so the mic would stay hot).
// A scroll is not an abandon: trackpad momentum would cancel holds the user never touched.
// A short or silent hold still ends cleanly: releasing is also how a typed draft is sent in this mode.

import { isTalkKey } from "./talkKey";

/** On `window` when a key press is stopped before any later listener there can hear it. */
export const KEY_TAKEN = "yoke-key-taken";

export interface PushToTalkHandlers {
  /** The hold began: open the mic. */
  onHoldStart: () => void;
  /** The user let go: close the mic and count down to the send. */
  onHoldEnd: () => void;
  /** The hold was abandoned: stop and send nothing. */
  onAbandon: () => void;
}

/** Bind the hold gesture on `target` (normally `window`). Returns an unbind function that also
 *  abandons a hold in progress, so leaving the mode can't strand a hot mic. */
export function bindPushToTalk(target: EventTarget, h: PushToTalkHandlers): () => void {
  let held = false;

  const abandon = () => {
    if (!held) return;
    held = false;
    h.onAbandon();
  };
  // Heard on the way down, since whatever acts on the key (a shortcut, a dialog) may stop it there.
  const chord = (ev: Event) => {
    if (!isTalkKey(ev as KeyboardEvent)) abandon();
  };
  const down = (ev: Event) => {
    const e = ev as KeyboardEvent;
    if (!isTalkKey(e) || e.repeat || held) return;
    held = true;
    h.onHoldStart();
  };
  const up = (ev: Event) => {
    const e = ev as KeyboardEvent;
    if (!isTalkKey(e) || !held) return;
    held = false;
    h.onHoldEnd();
  };

  target.addEventListener("keydown", chord, true);
  target.addEventListener("keydown", down);
  target.addEventListener(KEY_TAKEN, abandon);
  target.addEventListener("keyup", up);
  target.addEventListener("blur", abandon);
  target.addEventListener("mousedown", abandon);
  target.addEventListener("contextmenu", abandon);
  return () => {
    abandon();
    target.removeEventListener("keydown", chord, true);
    target.removeEventListener("keydown", down);
    target.removeEventListener(KEY_TAKEN, abandon);
    target.removeEventListener("keyup", up);
    target.removeEventListener("blur", abandon);
    target.removeEventListener("mousedown", abandon);
    target.removeEventListener("contextmenu", abandon);
  };
}
