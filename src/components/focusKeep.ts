// Keyboard focus across a redraw. Views and menus that redraw by replacing their DOM take the
// focused control out of the page, which leaves a keyboard user on <body> (arrow keys stop).
// Record where focus is before render(), and put it back on the same control after.

/** A group of controls whose focus is kept across a redraw. */
export interface FocusSpot {
  /** The part of the page the controls are in; without it, the whole page. */
  within?: string;
  /** The controls focus is kept on. */
  controls: string;
  /** An attribute naming each control; without it, a control is found again by its place. */
  key?: string;
  /** Where focus goes when the control is gone or can't take focus after the redraw. */
  fallback?: string;
}

const canTakeFocus = (el: HTMLElement | undefined): el is HTMLElement =>
  !!el && el.isConnected && !(el as HTMLButtonElement).disabled && !el.closest("[hidden], [inert]");

function controlsIn(spot: FocusSpot): HTMLElement[] {
  const root = spot.within ? document.querySelector(spot.within) : document;
  return root ? [...root.querySelectorAll<HTMLElement>(spot.controls)] : [];
}

/** Notes the focused control, if it is one of `spots`' controls; the function returned puts focus
 *  back on that control as now drawn. Call it before the redraw and the result after: once the
 *  redraw has replaced the control, the record of what had focus is gone. */
export function keepFocus(...spots: FocusSpot[]): () => void {
  const had = document.activeElement as HTMLElement | null;
  const spot = had && spots.find((s) => had.matches(s.controls) && (!s.within || had.closest(s.within)));
  if (!had || !spot) return () => {};
  const key = spot.key ? had.getAttribute(spot.key) : null;
  const at = controlsIn(spot).indexOf(had);
  return () => {
    // Not replaced, or focus has moved on since: nothing to put back.
    if (had.isConnected || (document.activeElement && document.activeElement !== document.body)) return;
    const now = controlsIn(spot);
    const same = key !== null ? now.find((el) => el.getAttribute(spot.key!) === key) : now[at];
    const fallback = spot.fallback ? document.querySelector<HTMLElement>(spot.fallback) ?? undefined : undefined;
    // A control that can't take focus in a way this can't see (hidden by CSS) hands it on too.
    for (const to of [same, fallback]) {
      if (!canTakeFocus(to)) continue;
      to.focus({ preventScroll: true });
      if (document.activeElement === to) return;
    }
  };
}

/** `render()`, keeping focus on the same control in `spots`. */
export function redrawKeepingFocus(render: () => void, ...spots: FocusSpot[]) {
  const back = keepFocus(...spots);
  render();
  back();
}
