// Yoke's own messages name a Settings section as "Settings → Accounts". Wherever such a message is
// shown, the name is a link that opens that section, from a click or from the keyboard. main.ts
// opens Settings on the event the link sends, so this module imports no view and any message
// (a toast, a banner, a notice) can use it.
import { focusKeyed, h } from "./dom";

/** The window event a Settings link sends; its detail is the section's heading. */
export const OPEN_SETTINGS_EVENT = "yoke:open-settings";

/** The headings of Yoke's Settings sections, as each section's h2 reads. */
export const SETTINGS_SECTIONS = [
  "1Password", "Accounts", "Agents", "Autonomy", "Blogs", "Credits", "Guidelines", "Help", "Idle agents",
  "Integrations", "Keyboard shortcuts", "Knightwatch reviews", "Macs", "Memory", "Plow", "Previews from removed projects",
  "Read aloud", "Risk levels", "Shipped chart", "Stop everything", "Text replacements", "Tool paths on this Mac",
  "Try a bot", "Updates", "Usage limits", "What leaves the Mac", "Your phone", "Your voice",
] as const;

/** Headings that became parts of another section, by the name they had: messages, notes and docs
 *  already written still name them. */
export const MOVED_SECTIONS: Record<string, { section: (typeof SETTINGS_SECTIONS)[number]; part: string }> = {
  "Paired Macs": { section: "Macs", part: "Paired with your account" },
  "Your Macs": { section: "Macs", part: "Agents and room on each Mac" },
};

// Longest first, so "Tool paths on this Mac" wins over a shorter heading it starts with.
const names = [...SETTINGS_SECTIONS, ...Object.keys(MOVED_SECTIONS)].sort((a, b) => b.length - a.length).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
// "System Settings → …" is macOS's app, and another product's "Settings → API Keys" names no heading here.
const PLACE = new RegExp(`(?<!System )Settings (?:→|>) (${names.join("|")})(?![\\w-])`, "g");

export type SettingsPiece = string | { label: string; section: string };

/** `text` cut into plain runs and the Settings places it names. */
export function settingsPlaces(text: string): SettingsPiece[] {
  const out: SettingsPiece[] = [];
  let at = 0;
  for (const m of text.matchAll(PLACE)) {
    if (m.index > at) out.push(text.slice(at, m.index));
    out.push({ label: m[0], section: m[1] });
    at = m.index + m[0].length;
  }
  if (at < text.length || !out.length) out.push(text.slice(at));
  return out;
}

/** Opens Settings at `section`. */
export function openSettingsSection(section: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT, { detail: section }));
}

/** A link to one Settings section; `before` runs first, such as closing the dialog it sits in. */
export function settingsLink(label: string, section: string, before?: () => void): HTMLAnchorElement {
  const a = h("a", { href: `#settings-${section.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, class: "settings-link" }, label);
  a.addEventListener("click", (event) => {
    event.preventDefault();
    before?.();
    openSettingsSection(section);
  });
  return a;
}

/** `text` as nodes, each Settings section it names a link to that section. Each link is keyed by
 *  its message and place in it, so a redraw of the same words keeps the keyboard on it. */
export function withSettingsLinks(text: string, before?: () => void): (string | HTMLAnchorElement)[] {
  return settingsPlaces(text).map((p, i) => (typeof p === "string" ? p : focusKeyed(settingsLink(p.label, p.section, before), `settings-link:${i}:${text}`)));
}
