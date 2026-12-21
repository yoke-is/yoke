// The rate limits on a self-hosted server: Cloudflare's rate-limiting binding's `limit({ key })`, as a
// fixed window of `period` seconds per key, counted in this process's memory. A restart forgets the counts.
// A key the relay builds from a client address it wasn't given (`unknown`, `join:unknown`) is shared by
// every client without a trusted proxy, so it gets a coarse cap, UNKNOWN_SHARE times the limit: it still
// bounds anonymous load, and one client needs that many tries to lock the others out. Limits keyed by
// person are counted as they are.
export const MAX_KEYS = 50000;
export const UNKNOWN_SHARE = 10;
const NO_ADDRESS = /(?:^|:)unknown$/;

export default function ({ limit, period }) {
  const windows = new Map();
  const span = period * 1000;
  return {
    async limit({ key }) {
      const now = Date.now();
      let w = windows.get(key);
      if (!w || now - w.start >= span) {
        // Many distinct keys at once: drop the windows that have ended before adding another.
        if (windows.size >= MAX_KEYS) for (const [k, old] of windows) if (now - old.start >= span) windows.delete(k);
        if (windows.size >= MAX_KEYS) return { success: false };
        w = { start: now, count: 0 };
        windows.set(key, w);
      }
      w.count += 1;
      return { success: w.count <= (NO_ADDRESS.test(key) ? limit * UNKNOWN_SHARE : limit) };
    },
  };
}
