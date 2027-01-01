// Loaded before Vitest's worker, which waits 60 s for each answer from the main process: here 3 s.
const real = globalThis.setTimeout;
globalThis.setTimeout = Object.assign((run, ms, ...rest) => real(run, ms === 60_000 ? 3_000 : ms, ...rest), real);
