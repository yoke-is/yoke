/** Pass to render() from a background read: the redraw waits for the next frame and is done
 *  once however many ask before it. Reads land in bursts (about ten at launch, each a full
 *  redraw of the window), which kept the first paint waiting. Frames, and so these redraws,
 *  wait while the window is hidden. It lives apart from app.ts so
 *  tests that stand in for app.ts need not provide it. */
export const SOON = Object.freeze({ soon: true });

/** How long after any redraw a background read's redraw waits, so reads that land a few frames
 *  apart (at launch: memory, voices, briefs, limits, task ids within about half a second) share
 *  one redraw of the window. Zero draws at the next frame, as before (`?nobatch` in the dev mock). */
export const SOON_BATCH = { ms: 300 };
