import type { View } from "./context";

/** Where the person is: a project's view with the task open beside it, or a full-window screen. */
export interface Place {
  project: string | null;
  mode: "view" | "settings" | "add" | "inbox" | "people";
  view: View;
  /** The task open on the Board, or beside Chat. */
  task: string | null;
  /** The person whose page People shows (`personKey`). */
  person?: string;
  /** Their inbox, rather than their page. */
  inbox?: true;
}

export const samePlace = (a: Place, b: Place) => a.project === b.project && a.mode === b.mode && a.view === b.view && a.task === b.task && a.person === b.person && !!a.inbox === !!b.inbox;

/** ⌘←'s trail of places, newest last. Every draw reports where it left the person; a place that
 *  differs from the last one is a step. Going back restores a place in several draws (the project,
 *  then its view, then the task once the Board lists it), so draws are not steps until the restore
 *  arrives or `RESTORE_MS` passes. */
export class NavHistory {
  static readonly MAX = 50;
  static readonly RESTORE_MS = 1500;
  private trail: Place[] = [];
  private here: Place | null = null;
  private restoring: { to: Place; until: number } | null = null;

  visit(place: Place, now: number): void {
    if (this.restoring && now > this.restoring.until) this.restoring = null;
    if (this.restoring) {
      if (samePlace(place, this.restoring.to)) this.restoring = null;
      this.here = place;
      return;
    }
    if (this.here && samePlace(this.here, place)) return;
    if (this.here) {
      this.trail.push(this.here);
      if (this.trail.length > NavHistory.MAX) this.trail.shift();
    }
    this.here = place;
  }

  /** The newest earlier place `exists` still allows (a removed project's places are dropped), or
   *  nothing when there's no way back. The caller restores it. */
  back(exists: (p: Place) => boolean, now: number): Place | undefined {
    while (this.trail.length) {
      const place = this.trail.pop()!;
      if (!exists(place) || (this.here && samePlace(place, this.here))) continue;
      this.restoring = { to: place, until: now + NavHistory.RESTORE_MS };
      return place;
    }
    return undefined;
  }
}
