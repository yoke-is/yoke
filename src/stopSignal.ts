/** Told when everything stops, for pieces of the window that hold work of their own (voice's
 *  listening and its countdown send). Kept apart from `stop.ts` so they needn't load the app. */
const listeners = new Set<() => void>();
const resumeListeners = new Set<() => void>();
let running = false;
let known = false;
/** Connections stay closed until the saved stop state has been read. */
export function connectionsRunning(): boolean { return running; }
/** Everything is known to be stopped, not only unread yet. */
export function everythingStopped(): boolean { return known && !running; }
export function observeStop(stopped: boolean) { known = true; running = !stopped; }
export function connectionPauseReason(action: string): string {
  return known ? `Stopped. Resume before ${action}.` : "Checking connection status. Try again shortly.";
}

/** Call `fn` each time everything stops; returns the unsubscribe. */
export function onStop(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Call `fn` each time everything resumes after a stop; returns the unsubscribe. */
export function onResume(fn: () => void): () => void {
  resumeListeners.add(fn);
  return () => void resumeListeners.delete(fn);
}

export function resumed() {
  running = true;
  for (const fn of [...resumeListeners]) fn();
}

export function stopped() {
  known = true;
  running = false;
  for (const fn of [...listeners]) fn();
}
