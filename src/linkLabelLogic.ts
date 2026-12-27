/** The longest address shown whole, without its `https://`. */
const MAX = 40;

/** How a long address that is its own link's words shows: `head` and `tail` are kept but not drawn, and
 *  `shown` is its site and the start of its path, up to the last part that fits. The site is never cut,
 *  and a name before an "@" that could pass for one isn't drawn. Null for one short enough to show as
 *  it is, or whose site a browser reads as another than it looks, such as `https://a.com\@b.com`. */
export function shortAddress(address: string): { head: string; shown: string; tail: string } | null {
  const head = /^(?:https?:\/\/)?(?:[^/?#]*@)?/i.exec(address)![0];
  const rest = address.slice(head.length);
  if (rest.length <= MAX) return null;
  const site = /^[^/?#]*/.exec(rest)![0].length;
  // A browser takes "\" for "/", so what follows one may not be where it seems.
  if (address.includes("\\") || hostOf(address) !== rest.slice(0, site).toLowerCase()) return null;
  const whole = /^.*[/?#]/.exec(rest.slice(0, MAX))?.[0].length ?? 0;
  // Where not even the path's first part fits, some of that part. Never half of a character.
  const end = whole > site + 1 ? whole : Math.max(site, MAX);
  const shown = rest.slice(0, end).replace(/[\uD800-\uDBFF]$/, "");
  return shown.length === rest.length ? null : { head, shown, tail: rest.slice(shown.length) };
}

function hostOf(address: string): string | null {
  try {
    return new URL(/^https?:/i.test(address) ? address : `https://${address}`).host;
  } catch {
    return null;
  }
}
