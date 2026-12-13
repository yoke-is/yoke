// Versioned captures of real app components in dev/mock.html, with synthetic data.
import { h } from "../dom";

export interface FeatureStep {
  text: string;
  target: { x: number; y: number };
}

export interface FeatureCapture {
  section: string;
  heading: string;
  id: string;
  image: string;
  alt: string;
  steps: readonly FeatureStep[];
}
export const RELEASE_FEATURES: readonly FeatureCapture[] = [
  { section: "agents-and-chat", heading: "Task and epic pills", id: "task-epic-pills", image: new URL("../assets/whats-new/v0.1.11/task-epic-pills.png", import.meta.url).href, alt: "Task and epic reference pills in chat", steps: [{"text": "Task and epic references are pills. Select one to read the task beside this conversation.", "target": {"x": 52, "y": 41}}, {"text": "Type @ to find a task to mention. The composer keeps the task your next message is about.", "target": {"x": 45, "y": 80}}] },
  { section: "agents-and-chat", heading: "Read a task without leaving chat", id: "task-details", image: new URL("../assets/whats-new/v0.1.11/task-details.png", import.meta.url).href, alt: "Task details beside chat", steps: [{"text": "The same task editor opens beside Chat. The conversation stays in place.", "target": {"x": 73, "y": 18}}, {"text": "Read Status, Size and the task description here; close the panel to return to the conversation.", "target": {"x": 65, "y": 45}}] },
  { section: "agents-and-chat", heading: "Keep your place", id: "keep-reading-place", image: new URL("../assets/whats-new/v0.1.11/keep-reading-place.png", import.meta.url).href, alt: "Chat retains its reading position through a refresh", steps: [{"text": "Read an earlier message while the team keeps working.", "target": {"x": 50, "y": 16}}, {"text": "Background refreshes retain this reading position instead of jumping to the latest message.", "target": {"x": 50, "y": 52}}] },
  { section: "agents-and-chat", heading: "Visual What's new", id: "visual-whats-new", image: new URL("../assets/whats-new/v0.1.11/visual-whats-new.png", import.meta.url).href, alt: "An enlarged feature capture in What\u2019s new", steps: [{"text": "The enlarged capture shows the real app controls for this feature.", "target": {"x": 40, "y": 48}}, {"text": "Close the enlarged view to return to the same release bullet.", "target": {"x": 75, "y": 11}}] },
  { section: "tasks-and-the-board", heading: "An epic's mini board", id: "epic-mini-board", image: new URL("../assets/whats-new/v0.1.11/epic-mini-board.png", import.meta.url).href, alt: "An epic\u2019s tasks grouped by column", steps: [{"text": "Each column groups the epic’s tasks by status.", "target": {"x": 58, "y": 39}}, {"text": "Select a task bar to open that task’s details.", "target": {"x": 85, "y": 48}}] },
  { section: "tasks-and-the-board", heading: "Start now", id: "start-now", image: new URL("../assets/whats-new/v0.1.11/start-now.png", import.meta.url).href, alt: "An unassigned task\u2019s Start now action", steps: [{"text": "Start now hands an unassigned task to an available agent.", "target": {"x": 42, "y": 93}}, {"text": "Status and assignee stay beside the action. If no agent can take the task, Yoke explains why.", "target": {"x": 35, "y": 52}}] },
  { section: "tasks-and-the-board", heading: "Clearer task details", id: "task-detail-fields", image: new URL("../assets/whats-new/v0.1.11/task-detail-fields.png", import.meta.url).href, alt: "Task Status, Size and labels", steps: [{"text": "Status names the task’s column, and Size has an outlined pill.", "target": {"x": 32, "y": 30}}, {"text": "Labels are controls: select one to see the matching tasks on the Board.", "target": {"x": 33, "y": 87}}] },
  { section: "memory", heading: "New chat lines go once", id: "memory-live-updates", image: new URL("../assets/whats-new/v0.1.11/memory-live-updates.png", import.meta.url).href, alt: "Memory reads new chat into an attributed timeline", steps: [{"text": "Memory sends new chat lines to this project’s live Sparkle conversation.", "target": {"x": 40, "y": 5}}, {"text": "While Sparkle is reading, this notice explains when to reopen Memory for the finds.", "target": {"x": 75, "y": 5}}] },
  { section: "memory", heading: "A vertical timeline", id: "memory-timeline", image: new URL("../assets/whats-new/v0.1.11/memory-timeline.png", import.meta.url).href, alt: "Newest-first Memory cards and People filter", steps: [{"text": "The newest timeline cards appear first, with their time beside the line.", "target": {"x": 9, "y": 30}}, {"text": "Each find keeps the person or agent who said it, alongside task and epic references.", "target": {"x": 27, "y": 48}}] },
  { section: "memory", heading: "Know when your key is saved", id: "sparkle-key-saved", image: new URL("../assets/whats-new/v0.1.11/sparkle-key-saved.png", import.meta.url).href, alt: "Sparkle key Saved in Keychain, Replace and Remove", steps: [{"text": "Saved in Keychain confirms that the Sparkle key is stored on this Mac.", "target": {"x": 14, "y": 54}}, {"text": "Use Replace for a different key or Remove to clear the saved key.", "target": {"x": 34, "y": 54}}] },
  { section: "settings", heading: "Jump to a section", id: "settings-navigation", image: new URL("../assets/whats-new/v0.1.11/settings-navigation.png", import.meta.url).href, alt: "Settings navigation beside the selected section", steps: [{"text": "Choose a section in this navigation to jump straight to it.", "target": {"x": 12, "y": 18}}, {"text": "The selected section and its controls appear alongside the navigation.", "target": {"x": 66, "y": 45}}] },
  { section: "rooms-and-privacy", heading: "Safer sharing", id: "redacted-sharing", image: new URL("../assets/whats-new/v0.1.11/redacted-sharing.png", import.meta.url).href, alt: "The sharing screen reports redacted secret-looking strings", steps: [{"text": "Selected text replaces secret-looking strings with [REDACTED SECRET] before sending.", "target": {"x": 48, "y": 21}}, {"text": "The warning is part of the sharing screen: detection can miss secrets, so check what you share.", "target": {"x": 50, "y": 34}}] },
];

const normalize = (s: string) => s.replace(/[’‘]/g, "'").replace(/:$/, "").trim();

/** Old saved release bodies have missing or unrelated ids; match their rendered heading. */
export function releaseCapture(version: string | undefined, section: string, li: HTMLLIElement): HTMLElement | null {
  if (version?.replace(/^v/, "") !== "0.1.11") return null;
  const heading = normalize(li.querySelector("strong")?.textContent ?? "");
  const feature = RELEASE_FEATURES.find(f => f.section === section && normalize(f.heading) === heading);
  return feature ? h("div", { class: "demo-scene demo-capture", "data-feature": feature.id, "aria-label": feature.alt }, h("img", { src: feature.image, alt: feature.alt, width: "320", height: "180" })) : null;
}

/** Only captured features have authored walkthrough notes; legacy demos remain unchanged. */
export function stepsFor(scene: HTMLElement): readonly FeatureStep[] {
  return RELEASE_FEATURES.find(feature => feature.id === scene.dataset.feature)?.steps ?? [];
}
