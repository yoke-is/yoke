/** Told when everything stops, for pieces of the window that hold work of their own (voice's
 *  listening and its countdown send). Kept apart from `stop.ts` so they needn't load the app. */
const listeners = new Set<() => void>();

/** Call `fn` each time everything stops; returns the unsubscribe. */
export function onStop(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export function stopped() {
  for (const fn of [...listeners]) fn();
}
