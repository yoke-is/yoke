/** Told when everything stops, for pieces of the window that hold work of their own (voice's
 *  listening and its countdown send). Kept apart from `stop.ts` so they needn't load the app. */
const listeners = new Set<() => void>();
let running = false;
/** Connections stay closed until the saved stop state has been read. */
export function connectionsRunning(): boolean { return running; }
export function observeStop(stopped: boolean) { running = !stopped; }

/** Call `fn` each time everything stops; returns the unsubscribe. */
export function onStop(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export function stopped() {
  running = false;
  for (const fn of [...listeners]) fn();
}
