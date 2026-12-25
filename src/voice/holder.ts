// Which composer hears the person when more than one is on the page (the chat's, and an open
// card's): the last one they used. Only that one opens the mic or answers the talk key.

let holder: HTMLElement | null = null;
const listeners = new Set<() => void>();
let noteRecords = false;

/** A voice note has the microphone, or gives it back. While it does no composer hears: Speak would
 *  otherwise send the note's words as they are said, before the person has read them. */
export function noteHasMic(on: boolean) {
  if (noteRecords === on) return;
  noteRecords = on;
  voiceMoved();
}
export const noteRecording = () => noteRecords;

/** Whether `el` is the composer the person used last. */
export const holdsVoice = (el: HTMLElement) => holder === el;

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

/** Whether `el` is the one that hears. With no composer used yet, or the last one gone from the
 *  page, each does except one that stands by, which waits to be used. While the last one is only
 *  hidden, as behind a canvas, none does: what is said then isn't for another box. */
export function hearsVoice(el: HTMLElement, standsBy: boolean): boolean {
  if (noteRecords) return false;
  return holder?.isConnected ? holder === el && !el.closest("[hidden]") : !standsBy;
}

/** Of the composers on the page or off it, the one to tell the person something in: the one used
 *  last if it is in view, else a main one in view, else the one used last, to be read there later. */
export function whereToTell<T extends { el: HTMLElement; standsBy: boolean }>(all: T[]): T | undefined {
  const inView = ({ el }: T) => el.isConnected && !el.closest("[hidden]");
  const last = all.find(({ el }) => el === holder && el.isConnected);
  return last && inView(last) ? last : all.find((c) => !c.standsBy && inView(c)) ?? last;
}

export function onVoiceHolder(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
