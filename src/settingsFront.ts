// Whether a channel's settings are in front of the other side panels. The panel opened last has the
// column on the right: opening the settings puts them in front, opening another panel puts them
// behind it, and a panel underneath stays open but isn't drawn and doesn't count as shown.
let front: string | null = null;
/** A task was opened over the settings, and is drawn in their place until it closes. */
let underTask = false;

/** Whether the channel settings opened in `project` cover whatever other side panel is open there. */
export function settingsInFront(project: string): boolean {
  return front === project;
}

export function putSettingsInFront(project: string): void {
  front = project;
  underTask = false;
}

/** A task opened beside the chat, in front of a channel's settings, or closed. */
export function putTaskOverSettings(over: boolean): void {
  underTask = over;
}

/** Whether a task opened after the channel settings covers them. */
export function settingsUnderTask(): boolean {
  return underTask;
}

/** Another panel opened in `project`, or its settings closed. */
export function putSettingsBehind(project: string): void {
  if (front === project) front = null;
}

type Hidden = "log" | "person";
const hides = new Map<Hidden, (project: string) => void>();
/** How the agents' log or a person's panel closes without drawing, for one opened later. Registered
 *  here because dm.ts can't import either: both reach the chat, which reads dm.ts. */
export function onHide(panel: Hidden, hide: (project: string) => void): void {
  hides.set(panel, hide);
}

/** Close the panels that would otherwise keep the column from the one just opened in `project`. */
export function hidePanels(project: string, ...panels: Hidden[]): void {
  for (const panel of panels) hides.get(panel)?.(project);
}
