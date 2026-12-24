import type { View } from "./context";

/** Where the person is: a project's view with what is open in it, or a full-window screen. */
export interface Place {
  project: string | null;
  mode: "view" | "settings" | "add" | "inbox" | "people";
  view: View;
  /** The task or epic open on the Board, or beside another view. */
  task: string | null;
  /** In Chat, the channel on screen. */
  channel?: string;
  /** In Chat, the first message of the thread open beside it. */
  thread?: string;
  /** The person whose page People shows (`personKey`). */
  person?: string;
  /** Their inbox, rather than their page. */
  inbox?: true;
}

/** A full-window screen is the same whatever view waits behind it. */
export const samePlace = (a: Place, b: Place) => a.project === b.project && a.mode === b.mode && (a.mode !== "view" || a.view === b.view) && a.task === b.task
  && a.channel === b.channel && a.thread === b.thread && a.person === b.person && !!a.inbox === !!b.inbox;

/** `kept`: what the person had there when they left it (its scroll). */
interface Step<K> { place: Place; kept?: K }
type Exists = (p: Place) => boolean;

/** The places the person has been, oldest first, and which of them they are at: Back and Forward
 *  move along them, and going somewhere new drops the ones ahead. Every draw reports where it left
 *  the person; a place that differs from the one they are at is a step. Restoring a place takes
 *  several draws (the project, then its view, then the task once the Board lists it), so draws are
 *  not steps until the restore arrives or `RESTORE_MS` passes. */
export class NavHistory<K = undefined> {
  /** The most places kept behind the one the person is at. */
  static readonly MAX = 50;
  static readonly RESTORE_MS = 1500;
  private steps: Step<K>[] = [];
  private at = -1;
  /** `seen`: the latest place drawn on the way. */
  private restoring: { until: number; seen?: Place } | null = null;

  /** Take in the place drawn now; true when it is a new step. `leave` reads what to keep of the last one. */
  visit(place: Place, now: number, leave?: () => K): boolean {
    const here = this.steps[this.at];
    if (here && samePlace(here.place, place)) {
      this.restoring = null;
      return false;
    }
    if (this.restoring) {
      const { until, seen } = this.restoring;
      if (now <= until) {
        this.restoring.seen = place;
        return false;
      }
      // The same screen drawn again: what it waits for may still come.
      if (seen && samePlace(seen, place)) return false;
      this.restoring = null;
      // The restore got only as far as `seen`, and the person went on from there.
      if (seen) here.place = seen;
    }
    if (here) here.kept = leave?.();
    this.steps.splice(this.at + 1, Infinity, { place });
    if (this.steps.length > NavHistory.MAX + 1) this.steps.shift();
    this.at = this.steps.length - 1;
    return true;
  }

  /** The nearest place that way that `exists` still allows (not one of a removed project). */
  private next(by: 1 | -1, exists: Exists): number {
    const here = this.steps[this.at];
    for (let i = this.at + by; i >= 0 && i < this.steps.length; i += by) {
      if (exists(this.steps[i].place) && !samePlace(this.steps[i].place, here.place)) return i;
    }
    return -1;
  }

  can(by: 1 | -1, exists: Exists): boolean {
    return this.next(by, exists) >= 0;
  }

  /** Move one place back or forward; nothing when there is none. The caller restores it. */
  go(by: 1 | -1, exists: Exists, now: number, leave?: () => K): Step<K> | undefined {
    const to = this.next(by, exists);
    if (to < 0) return undefined;
    // Left before it was restored, it still has what was kept of it.
    if (!this.restoring) this.steps[this.at].kept = leave?.();
    this.at = to;
    this.restoring = { until: now + NavHistory.RESTORE_MS };
    return this.steps[to];
  }
}
