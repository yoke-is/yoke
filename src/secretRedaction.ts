/** Best-effort outbound screen, not a guarantee: prefer hiding a suspicious word
 * (including hashes/paths) to leaking a key. Keep in sync with secrets.rs and the
 * shared fixtures. Local source text is never changed. */
export const SECRET_MARKER = "[REDACTED SECRET]";
const PREFIXES = ["sk-ant-", "sk-", "spk_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "xoxb-", "xoxp-", "xoxa-", "xoxr-", "xoxs-", "AKIA", "ASIA"];

// Links anyone may open by design, so their ids aren't keys; only a known prefix in the id is hidden.
// Just the shape such a link has, for the kinds of Chief share link confirmed so far (one trailing
// slash allowed): anything else is screened like any other word.
const PUBLIC_LINK = /https:\/\/chief\.bot\/shared\/(?:capture|chat)\/([A-Za-z0-9_-]{1,64})\/?(?![A-Za-z0-9_+\/=-])/;
const PIECE = new RegExp(`${PUBLIC_LINK.source}|[A-Za-z0-9_+\\/=\\-]+`, "g");

function prefixed(word: string): boolean {
  return PREFIXES.some((p) => {
    for (let at = word.indexOf(p); at >= 0; at = word.indexOf(p, at + 1)) {
      if ((at === 0 || !/[A-Za-z0-9]/.test(word[at - 1])) && word.length - at - p.length >= (p === "AKIA" || p === "ASIA" ? 16 : 8)) return true;
    }
    return false;
  });
}

export function redactSecrets(text: string, replace: (word: string) => string = () => SECRET_MARKER): string {
  return text.replace(PIECE, (word, id?: string) => {
    if (id !== undefined) return prefixed(id) ? replace(word) : word;
    if (prefixed(word)) return replace(word);
    if (word.length < 32) return word;
    const counts = new Map<string, number>();
    for (const c of word) counts.set(c, (counts.get(c) ?? 0) + 1);
    let entropy = 0;
    for (const n of counts.values()) {
      const p = n / word.length;
      entropy -= p * Math.log2(p);
    }
    return entropy >= 4 || (word.length >= 40 && /^[a-fA-F0-9]+$/.test(word) && entropy >= 3) ? replace(word) : word;
  });
}
