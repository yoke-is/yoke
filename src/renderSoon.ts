/** Pass to render() from a background read: the redraw waits for the next frame and is done
 *  once however many ask before it. Reads land in bursts (about ten at launch, each a full
 *  redraw of the window), which kept the first paint waiting. Frames, and so these redraws,
 *  wait while the window is hidden. It lives apart from app.ts so
 *  tests that stand in for app.ts need not provide it. */
export const SOON = Object.freeze({ soon: true });

/** Pass to render() when a poll brought something new to `project`'s thread and nothing else
 *  changed. It waits as SOON does unless the window is hidden, and a redraw asked for only this way touches only what shows
 *  that thread: the rest of the window stays as it is (main.ts). */
export class Arrival {
  constructor(readonly project: string) {}
}

/** How long after any redraw a background read's redraw waits, so reads that land a few frames
 *  apart (at launch: memory, voices, briefs, limits, task ids within about half a second) share
 *  one redraw of the window. Zero draws at the next frame, as before (`?nobatch` in the dev mock). */
export const SOON_BATCH = { ms: 300 };
