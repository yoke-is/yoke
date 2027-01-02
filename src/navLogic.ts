import type { View } from "./context";

/** Where the person is: a project's view with what is open in it, or a full-window screen. */
export interface Place {
  project: string | null;
  mode: "view" | "settings" | "add" | "inbox" | "people";
  view: View;
  /** The task or epic open on the Board, beside another view, or over the Inbox. */
  task: string | null;
  /** The project of a task open over the Inbox, which lists every project's. */
  taskOf?: string;
  /** On the Board, the label its lanes are narrowed to. */
  label?: string;
  /** In Chat, the channel on screen. */
  channel?: string;
  /** In Chat, the first message of the thread open beside it. */
  thread?: string;
  /** In Chat, the list of the person's threads is shown in place of the channel. */
  threads?: true;
  /** In Chat, the New chat page is shown in place of the channel. */
  newChat?: true;
  /** The person whose page People shows (`personKey`). */
  person?: string;
  /** Their inbox, rather than their page. */
  inbox?: true;
}

/** A full-window screen is the same whatever view waits behind it. */
const parts = (p: Place) => [p.project, p.mode, p.mode === "view" ? p.view : null, p.task, p.taskOf, p.label, p.channel, p.thread, !!p.threads, !!p.newChat, p.person, !!p.inbox];
export const samePlace = (a: Place, b: Place) => between(a, b, b);
/** Every part of `p` is as it is at `a` or at `b`. */
function between(p: Place, a: Place, b: Place): boolean {
  const [from, to] = [parts(a), parts(b)];
  return parts(p).every((x, i) => x === from[i] || x === to[i]);
}

/** `kept`: what the person had there when they left it (its scroll). */
interface Step<K> { place: Place; kept?: K }
type Exists = (p: Place) => boolean;

/** The places the person has been, oldest first, and which of them they are at: Back and Forward
 *  move along them, and going somewhere new drops the ones ahead. Every draw reports where it left
 *  the person; a place that differs from the one they are at is a step. Restoring a place can end
 *  later (the task opens once the Board lists it): until then a draw between the first one after
 *  `go` and the place asked for is on the way there, and any other is the person going elsewhere. */
export class NavHistory<K = undefined> {
  /** The most places kept behind the one the person is at. */
  static readonly MAX = 50;
  private steps: Step<K>[] = [];
  private at = -1;
  /** The step the person is at is the one made last. */
  private made = false;
  /** `from`: the first place drawn on the way. */
  private restoring: { from?: Place } | null = null;

  /** Take in the place drawn now; true when it is a new step. `leave` reads what to keep of the last one.
   *  `sameTurn`: nothing was on screen since the last call, so a step it made was only on the way here. */
  visit(place: Place, leave?: () => K, sameTurn = false): boolean {
    const here = this.steps[this.at];
    if (here && samePlace(here.place, place)) {
      this.restoring = null;
      return false;
    }
    if (here && sameTurn && this.made) {
      const before = this.steps[this.at - 1];
      if (before && samePlace(before.place, place)) {
        this.steps.length = this.at--;
        this.made = false;
      } else here.place = place;
      return true;
    }
    if (this.restoring && between(place, (this.restoring.from ??= place), here.place)) return false;
    // Left before it was restored, it still has what was kept of it.
    if (here && !this.restoring) here.kept = leave?.();
    this.restoring = null;
    this.steps.splice(this.at + 1, Infinity, { place });
    if (this.steps.length > NavHistory.MAX + 1) this.steps.shift();
    this.at = this.steps.length - 1;
    this.made = true;
    return true;
  }

  /** What the restore waited for isn't there any more: the person is at `place`, as far as it got. */
  settle(place: Place) {
    if (!this.restoring) return;
    this.restoring = null;
    this.steps[this.at].place = place;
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
  go(by: 1 | -1, exists: Exists, leave?: () => K): Step<K> | undefined {
    const to = this.next(by, exists);
    if (to < 0) return undefined;
    if (!this.restoring) this.steps[this.at].kept = leave?.();
    this.at = to;
    this.made = false;
    this.restoring = {};
    return this.steps[to];
  }
}
