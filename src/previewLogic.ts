// Pure logic for an agent row's live preview: the last few meaningful lines of
// its terminal, without the TUI's frame and with secret-looking strings hidden.
// No DOM, no Tauri.

export const PREVIEW_LINES = 3;

/** Box-drawing, block and rule characters a TUI frames its screen with. */
const FRAME = /[─-▟]/g;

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

/** Footer and input-box lines of the agent TUIs, not the agent's own work. */
const CHROME = [
  /^[❯›>]\s*$/u, // the empty input prompt
  /^⏵⏵/u, // Claude Code's mode line
  /\besc to interrupt\b/i,
  /\? for shortcuts/i,
  /shift\+tab to cycle/i,
  /\bctrl\+[a-z] /i,
  /⏎ send/u,
  /\d+% context left/i,
  ...STATUS,
  /\bupdate installed\b|\brestart to update\b/i,
  /^(?:⎿\s*)?Tip: /u,
];

/** The last `n` lines worth reading off a screen, frame and footer removed. */
export function previewLines(screen: string[], n = PREVIEW_LINES): string[] {
  const out: string[] = [];
  for (const raw of screen) {
    // A rule, even one with a name drawn into it ("──── app ─").
    if (/[\u2500-\u259f]{3,}/.test(raw)) continue;
    const line = raw.replace(/ /g, " ").replace(FRAME, " ").replace(/\s+/g, " ").trim();
    // A rule or frame row leaves nothing, or only stray punctuation.
    if (!/[\p{L}\p{N}]/u.test(line)) continue;
    if (CHROME.some((re) => re.test(line))) continue;
    out.push(redact(line));
  }
  return out.slice(-n);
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
