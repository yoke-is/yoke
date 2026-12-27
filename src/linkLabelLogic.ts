/** The longest address shown whole, without its `https://`. */
const MAX = 40;

/** How a long address that is its own link's words shows: `head` and `tail` are kept but not drawn, and
 *  `shown` is its site and the start of its path, up to the last part that fits. The site is never cut,
 *  and a name before an "@" that could pass for one isn't drawn. Null for one short enough to show as
 *  it is, or that a browser would open somewhere other than where it reads as going. */
export function shortAddress(address: string): { head: string; shown: string; tail: string } | null {
  const head = /^(?:https?:\/\/)?(?:[^/?#]*@)?/i.exec(address)![0];
  const rest = address.slice(head.length);
  if (rest.length <= MAX) return null;
  const site = /^[^/?#]*/.exec(rest)![0].length;
  if (!opensAsWritten(address, rest.slice(0, site).toLowerCase() + rest.slice(site))) return null;
  const whole = /^.*[/?#]/.exec(rest.slice(0, MAX))?.[0].length ?? 0;
  // Where not even the path's first part fits, some of that part. Never half of a character.
  const end = whole > site + 1 ? whole : Math.max(site, MAX);
  const shown = rest.slice(0, end).replace(/[\uD800-\uDBFF]$/, "");
  return shown.length === rest.length ? null : { head, shown, tail: rest.slice(shown.length) };
}

/** Whether a browser opens `address` at `rest`, its site and what follows. It takes "\" for "/" and works
 *  out "..", so what isn't drawn could otherwise lead away from what is. */
function opensAsWritten(address: string, rest: string): boolean {
  try {
    const { host, pathname, search, hash } = new URL(/^https?:/i.test(address) ? address : `https://${address}`);
    return decodeURIComponent(host + pathname + search + hash) === decodeURIComponent(rest);
  } catch {
    return false;
  }
}
