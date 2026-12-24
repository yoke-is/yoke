// The rate limits on a self-hosted server: Cloudflare's rate-limiting binding's `limit({ key })`, as a
// fixed window of `period` seconds per key, counted in this process's memory. A restart forgets the counts.
// front.mjs gives every request its client's address (an IPv6 client's /64), so per-address keys are real clients.
export const MAX_KEYS = 50000;

export default function ({ limit, period }) {
  const windows = new Map();
  const span = period * 1000;
  return {
    async limit({ key }) {
      const now = Date.now();
      let w = windows.get(key);
      if (!w || now - w.start >= span) {
        // Many distinct keys at once: drop the windows that have ended, else the oldest, before adding another.
        // The map keeps start order, so the ended windows are the first ones.
        if (windows.size >= MAX_KEYS) for (const [k, old] of windows) { if (now - old.start < span) break; windows.delete(k); }
        if (windows.size >= MAX_KEYS) windows.delete(windows.keys().next().value);
        windows.delete(key);
        w = { start: now, count: 0 };
        windows.set(key, w);
      }
      w.count += 1;
      return { success: w.count <= limit };
    },
  };
}
