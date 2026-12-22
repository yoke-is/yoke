// Which composer hears the person when more than one is on the page (the chat's, and an open
// card's): the last one they used. Only that one opens the mic or answers the talk key.

let holder: HTMLElement | null = null;
const listeners = new Set<() => void>();

/** A composer taken off the page, or hidden with its panel, no longer hears anyone. */
const live = (el: HTMLElement) => el.isConnected && !el.closest("[hidden]");

export function takeVoice(el: HTMLElement) {
  if (holder === el) return;
  holder = el;
  voiceMoved();
}

/** Tell every composer to look again at which one hears: one was hidden, shown or closed. */
export function voiceMoved() {
  for (const fn of [...listeners]) fn();
}

/** A composer that closes gives the voice back at once. */
export function dropVoice(el: HTMLElement) {
  if (holder !== el) return;
  holder = null;
  voiceMoved();
}

/** Whether `el` is the one that hears. With no composer used yet, or the last one gone, each does
 *  except one that stands by, which waits to be used. */
export function hearsVoice(el: HTMLElement, standsBy: boolean): boolean {
  return holder && live(holder) ? holder === el : !standsBy;
}

export function onVoiceHolder(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
