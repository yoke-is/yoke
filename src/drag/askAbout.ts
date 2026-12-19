// The hook a ? help icon asks through. Drag to ask installs it, so the icon's module pulls in
// none of the drag and chat code, and a window without drag to ask has none.

let handler: ((control: Element) => boolean) | null = null;

export function setAskAbout(h: (control: Element) => boolean): void {
  handler = h;
}

/**
 * Box `control` as a drag would, then open the Ask window about it, which sends the opening
 * question. False when there is no project to ask in, or drag to ask isn't installed.
 */
export function askAbout(control: Element): boolean {
  return handler?.(control) ?? false;
}

/** Whether this window asks about what's boxed at all (a browser guest's doesn't). */
export function asksAbout(): boolean {
  return handler !== null;
}
