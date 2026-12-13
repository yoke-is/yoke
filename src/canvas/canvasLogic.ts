// Saving a canvas: edits are written a second after they stop, one write at a
// time, and a failed write is tried again: with the next edit, on close, or,
// unless it can't succeed as it is, after a few seconds.
import type { CanvasScene } from "./adapter";

/** How long after the last edit a canvas is written. */
export const SAVE_DELAY_MS = 1000;
/** How long after a failed write it is tried again; each failure since the last edit doubles it, up to RETRY_MAX_MS. */
export const RETRY_MS = 5000;
export const RETRY_MAX_MS = 5 * 60 * 1000;

/** Epics and tasks carry a canvas. */
export function hasCanvas(issueType: string): boolean {
  return issueType === "epic" || issueType === "task";
}

/** Where a bead's canvas `canvas` is kept in the project (the backend's canvas::canvas_path). */
export function canvasPath(bead: string, canvas: string): string {
  return `.yoke/canvas/${bead}/${canvas}.excalidraw`;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The canvases attached to `bead`: each one a comment names, in the order they were attached. */
export function attachedCanvases(bead: string, comments: readonly { text: string }[]): string[] {
  const named = new RegExp(`\\.yoke/canvas/${escape(bead)}/([a-z0-9][a-z0-9-]{0,39})\\.excalidraw`, "g");
  const found: string[] = [];
  for (const c of comments) for (const m of c.text.matchAll(named)) if (!found.includes(m[1])) found.push(m[1]);
  return found;
}

/** The ticket that hands a canvas sent to agents in folder `dir` to the Concierge. */
export function sendTicket(bead: string, dir: string, picture: boolean): string {
  return `${bead}: work from the canvas at ${dir}/ (brief.md first${picture ? ", canvas.png for layout" : ""}). It's a snapshot: read it, not the live canvas.`;
}

/** A new canvas's id: sorts by when it was made, and is a valid canvas id. */
export function newCanvasId(now = Date.now(), random = Math.random): string {
  return `${now.toString(36)}-${Math.floor(random() * 36 ** 4).toString(36).padStart(4, "0")}`;
}

/** The error kind a retry of the same scene can't fix: the scene itself was refused. */
const REFUSED = "invalid";

export type SaveState = { kind: "saved" } | { kind: "saving" } | { kind: "failed"; message: string };

export class SaveQueue {
  private next: CanvasScene | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> = Promise.resolve();
  private disposed = false;
  /** Failed writes in a row since the last edit. */
  private failures = 0;

  constructor(
    private readonly write: (scene: CanvasScene) => Promise<void>,
    private readonly onState: (s: SaveState) => void = () => {},
    private readonly delay = SAVE_DELAY_MS,
    private readonly retry = RETRY_MS,
  ) {}

  /** An edit that hasn't been written, or whose write failed. */
  get unsaved(): boolean {
    return this.next !== null;
  }

  /** An edit: written once edits pause for `delay`. */
  push(scene: CanvasScene) {
    if (this.disposed) return;
    // A new edit is a fresh attempt: the backoff from earlier failures doesn't hold it back.
    this.failures = 0;
    this.next = scene;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), this.delay);
  }

  /** Write the newest unsaved edit now; resolves once every write so far has finished. */
  flush(): Promise<void> {
    clearTimeout(this.timer);
    this.running = this.running.then(async () => {
      const scene = this.next;
      if (!scene) return;
      this.next = null;
      this.onState({ kind: "saving" });
      try {
        await this.write(scene);
        if (!this.next && !this.disposed) this.onState({ kind: "saved" });
      } catch (e) {
        if (this.disposed) return;
        // Keep it unless a newer edit has replaced it, so the next flush tries again.
        this.next ??= scene;
        this.onState({ kind: "failed", message: errorText(e) });
        if (errorKind(e) === REFUSED) return;
        clearTimeout(this.timer);
        const wait = Math.min(this.retry * 2 ** this.failures++, RETRY_MAX_MS);
        this.timer = setTimeout(() => void this.flush(), wait);
      }
    });
    return this.running;
  }

  /** Drop what's unsaved and never write again. */
  dispose() {
    this.disposed = true;
    this.next = null;
    clearTimeout(this.timer);
  }
}

function errorKind(e: unknown): string {
  return e && typeof e === "object" && "kind" in e ? String((e as { kind: unknown }).kind) : "";
}

function errorText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}
