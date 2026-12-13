// Versioned captures of real app components in dev/mock.html, with synthetic data.
import { h } from "../dom";

export interface FeatureCapture {
  section: string;
  heading: string;
  id: string;
  image: string;
  alt: string;
}
export const RELEASE_FEATURES: readonly FeatureCapture[] = [
  { section: "agents-and-chat", heading: "Task and epic pills", id: "task-epic-pills", image: new URL("../assets/whats-new/v0.1.11/task-epic-pills.png", import.meta.url).href, alt: "Task and epic reference pills in chat" },
  { section: "agents-and-chat", heading: "Read a task without leaving chat", id: "task-details", image: new URL("../assets/whats-new/v0.1.11/task-details.png", import.meta.url).href, alt: "Task details beside chat" },
  { section: "agents-and-chat", heading: "Keep your place", id: "keep-reading-place", image: new URL("../assets/whats-new/v0.1.11/keep-reading-place.png", import.meta.url).href, alt: "Chat retains its reading position through a refresh" },
  { section: "agents-and-chat", heading: "Visual What's new", id: "visual-whats-new", image: new URL("../assets/whats-new/v0.1.11/visual-whats-new.png", import.meta.url).href, alt: "An enlarged feature capture in What\u2019s new" },
  { section: "tasks-and-the-board", heading: "An epic's mini board", id: "epic-mini-board", image: new URL("../assets/whats-new/v0.1.11/epic-mini-board.png", import.meta.url).href, alt: "An epic\u2019s tasks grouped by column" },
  { section: "tasks-and-the-board", heading: "Start now", id: "start-now", image: new URL("../assets/whats-new/v0.1.11/start-now.png", import.meta.url).href, alt: "An unassigned task\u2019s Start now action" },
  { section: "tasks-and-the-board", heading: "Clearer task details", id: "task-detail-fields", image: new URL("../assets/whats-new/v0.1.11/task-detail-fields.png", import.meta.url).href, alt: "Task Status, Size and labels" },
  { section: "memory", heading: "New chat lines go once", id: "memory-live-updates", image: new URL("../assets/whats-new/v0.1.11/memory-live-updates.png", import.meta.url).href, alt: "Memory reads new chat into an attributed timeline" },
  { section: "memory", heading: "A vertical timeline", id: "memory-timeline", image: new URL("../assets/whats-new/v0.1.11/memory-timeline.png", import.meta.url).href, alt: "Newest-first Memory cards and People filter" },
  { section: "memory", heading: "Know when your key is saved", id: "sparkle-key-saved", image: new URL("../assets/whats-new/v0.1.11/sparkle-key-saved.png", import.meta.url).href, alt: "Sparkle key Saved in Keychain, Replace and Remove" },
  { section: "settings", heading: "Jump to a section", id: "settings-navigation", image: new URL("../assets/whats-new/v0.1.11/settings-navigation.png", import.meta.url).href, alt: "Settings navigation beside the selected section" },
  { section: "rooms-and-privacy", heading: "Safer sharing", id: "redacted-sharing", image: new URL("../assets/whats-new/v0.1.11/redacted-sharing.png", import.meta.url).href, alt: "The sharing screen reports redacted secret-looking strings" },
];

const normalize = (s: string) => s.replace(/[’‘]/g, "'").replace(/:$/, "").trim();

/** Old saved release bodies have missing or unrelated ids; match their rendered heading. */
export function releaseCapture(version: string | undefined, section: string, li: HTMLLIElement): HTMLElement | null {
  if (version?.replace(/^v/, "") !== "0.1.11") return null;
  const heading = normalize(li.querySelector("strong")?.textContent ?? "");
  const feature = RELEASE_FEATURES.find(f => f.section === section && normalize(f.heading) === heading);
  return feature ? h("div", { class: "demo-scene demo-capture", "data-feature": feature.id, "aria-label": feature.alt }, h("img", { src: feature.image, alt: feature.alt, width: "320", height: "180" })) : null;
}
