// Pure logic for an agent row's status: the line an agent's screen shows while it works
// ("✻ Booping… (36m 3s · ↓ 56.6k tokens)"), with secret-looking strings hidden. No DOM, no Tauri.

/** The spinner glyphs Claude Code and Codex lead their working line with. */
const SPINNER = "·✢✳✶✻✽*◦•";
/**
 * A spinner, its activity, then a parenthesis that opens with its running time or a key hint:
 * "✻ Booping… (36m 3s · ↓ 56.6k tokens · esc to interrupt)". The activity ends in "…"
 * ("Razzle-dazzling…", "Running 3 agents…"), or is Codex's "◦ Working": the same
 * glyphs are list bullets, and "* Retry (30s timeout)" is prose, not a status.
 */
const WORD = "\\p{L}[\\p{L}'’-]*";
const MORE = "[\\p{L}\\p{N}][\\p{L}\\p{N}'’-]*";
const ACTIVITY = `[${SPINNER}] ${WORD}(?: ${MORE})*(?:…|\\.\\.\\.)|[◦•] Working`;
const WORKING = new RegExp(`^((?:${ACTIVITY})) \\(([^()]*)\\)$`, "u");
/** A key hint segment: "esc to interrupt", "ctrl+t to show todos", "shift+tab to cycle". */
const HINT = /^(?:esc|ctrl\+\w|shift\+tab)\b.* to /i;
/** The parenthesis opens with a running time ("6s", "36m 3s") or a key hint. */
const opens = (first: string) => /^\d+[hms]\b/.test(first) || HINT.test(first);

/**
 * The lowest working line on an agent's screen, wherever it sits, without its key hints;
 * null when there is none (done, idle, or waiting on a prompt).
 */
export function statusLine(screen: string[]): string | null {
  for (let i = screen.length - 1; i >= 0; i--) {
    const line = screen[i].replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
    const m = WORKING.exec(line);
    if (!m) continue;
    const parts = m[2].split(/ [·•] /);
    // Codex's bare "Working" always carries its interrupt hint; "• Working (30s timeout)" is prose.
    if (!opens(parts[0]) || (m[1].endsWith(" Working") && !parts.some((x) => HINT.test(x)))) continue;
    const kept = parts.filter((x) => !HINT.test(x)).map(redact).join(" · ");
    return `${redact(m[1])}${kept ? ` (${kept})` : ""}`;
  }
  return null;
}

/** Kitchen's tmux status lines: "yoke/panel | eng | 8691af29", "yoke/x | eng | idle" (any state
 *  word), "yoke | cooks 13/17 | unread 0". */
const STATUS = [/^[\w.-]+\/[\w.-]+ \| [\w-]+ \| (?:[0-9a-f]{6,}|[a-z]+)$/, /^[\w.-]+ \| cooks \d+\/\d+ \| unread \d+$/];

/** A full screen without the blank rows at its end or the tmux status line under them. */
export function withoutStatusLine(lines: string[]): string[] {
  let n = lines.length;
  const blank = () => n > 0 && !lines[n - 1].trim();
  while (blank()) n--;
  if (n > 0 && STATUS.some((re) => re.test(lines[n - 1].trim()))) n--;
  while (blank()) n--;
  return lines.slice(0, n);
}

const HIDDEN = "•••";

/** Strings shaped like credentials, replaced so a preview never shows one. */
const SECRETS: RegExp[] = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}/g, // OpenAI, Anthropic, Stripe
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\bA(?:KIA|SIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
  /\bops_[A-Za-z0-9_-]{20,}/g, // 1Password service account
  /\b(?:cht|user|msg)_[A-Za-z0-9]{6,}/g, // Plow ids
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
];

/** `token=…`, `password: …`, `Authorization: Bearer …`: the value. */
const ASSIGNED = /\b((?:[A-Za-z_]*(?:token|secret|passw(?:or)?d|api[_-]?key|auth))\s*[=:]\s*(?:Bearer\s+)?)("[^"]*"|'[^']*'|\S+)/gi;
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g;

/** A long run of letters and digits with both in it, as keys and hashes are. */
const OPAQUE = /[A-Za-z0-9_+=-]{32,}/g;
/** A shorter unbroken one with several digits, as vault and item ids are. */
const OPAQUE_ID = /\b[A-Za-z0-9]{20,}\b/g;

/**
 * Line by line: a key the terminal wrapped shows its first part's shapes only, so a long
 * one split past 32 characters on a line can show a fragment. Names like `auth: required`
 * lose their value too; a hidden word costs less than a shown key.
 */
export function redact(line: string): string {
  let s = line;
  for (const re of SECRETS) s = s.replace(re, HIDDEN);
  s = s.replace(ASSIGNED, (_m, key: string, value: string) => (value === HIDDEN ? key + value : key + HIDDEN));
  s = s.replace(BEARER, (_m, key: string) => key + HIDDEN);
  s = s.replace(OPAQUE, (m) => (/[0-9]/.test(m) && /[A-Za-z]/.test(m) ? HIDDEN : m));
  s = s.replace(OPAQUE_ID, (m) => ((m.match(/[0-9]/g)?.length ?? 0) >= 3 && /[A-Za-z]/.test(m) ? HIDDEN : m));
  return s;
}
