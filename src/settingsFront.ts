// Whether a channel's settings are in front of the other side panels. The panel opened last has the
// column on the right: opening the settings puts them in front, opening another panel puts them
// behind it, and a panel underneath stays open but doesn't count as shown.
let front: string | null = null;

/** Whether the channel settings opened in `project` cover whatever other side panel is open there. */
export function settingsInFront(project: string): boolean {
  return front === project;
}

export function putSettingsInFront(project: string): void {
  front = project;
}

/** Another panel opened in `project`, or its settings closed. */
export function putSettingsBehind(project: string): void {
  if (front === project) front = null;
}
