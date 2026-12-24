// Free-mail and disposable domains: Kikobeats/free-email-domains (MIT, LICENSES/MIT-free-email-domains.txt)
// merged with disposable-email-domains (CC0, LICENSES/CC0-disposable-email-domains.txt).
import freeDomains from "./freeEmailDomains.json";

/** How many domains a project may be shared with. */
export const DOMAINS_MAX = 10;

// Built on first use: most rooms never share with a domain.
let free: Set<string> | null = null;

/** A domain in the one form every comparison uses: trimmed, lowercase, an internationalized name in its
 *  `xn--` form. Null when it isn't a host name at all. */
function canonical(input: string): string | null {
  const raw = input.trim().toLowerCase().replace(/\.$/, "");
  if (!raw || /[\s/@:?#[\]\\%]/.test(raw)) return null;
  let host: string;
  try {
    host = new URL(`http://${raw}`).hostname;
  } catch {
    return null;
  }
  return host || null;
}

/** The domain the host typed, ready to store, or why it can't be shared with: at least two labels,
 *  letters, digits and hyphens only, at most 253 characters, and not a free-mail or disposable one,
 *  whose addresses anyone can get. */
export function sharingDomain(input: string): { domain: string } | { error: "bad_domain" | "free_domain" } {
  const domain = canonical(input);
  if (!domain || domain.length > 253) return { error: "bad_domain" };
  const labels = domain.split(".");
  if (labels.length < 2 || !labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return { error: "bad_domain" };
  if (/^\d+$/.test(labels.at(-1)!)) return { error: "bad_domain" };
  if ((free ??= new Set<string>(freeDomains as string[])).has(domain)) return { error: "free_domain" };
  return { domain };
}

/** The domain of an email address, after its last `@`, in the stored form; null without one. */
export function addressDomain(address: string): string | null {
  const at = address.lastIndexOf("@");
  if (at < 1) return null;
  return canonical(address.slice(at + 1));
}
