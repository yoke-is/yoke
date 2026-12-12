// Saving a canvas: edits are written a second after they stop, one write at a
// time, and a failed write is tried again with the next edit or on close.
import type { CanvasScene } from "./adapter";

/** How long after the last edit a canvas is written. */
export const SAVE_DELAY_MS = 1000;

/** Epics and tasks carry a canvas. */
export function hasCanvas(issueType: string): boolean {
  return issueType === "epic" || issueType === "task";
}

export type SaveState = { kind: "saved" } | { kind: "saving" } | { kind: "failed"; message: string };

export class SaveQueue {
  private next: CanvasScene | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> = Promise.resolve();

  constructor(
    private readonly write: (scene: CanvasScene) => Promise<void>,
    private readonly onState: (s: SaveState) => void = () => {},
    private readonly delay = SAVE_DELAY_MS,
  ) {}

  /** An edit: written once edits pause for `delay`. */
  push(scene: CanvasScene) {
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
        if (!this.next) this.onState({ kind: "saved" });
      } catch (e) {
        // Keep it unless a newer edit has replaced it, so the next flush tries again.
        this.next ??= scene;
        this.onState({ kind: "failed", message: errorText(e) });
      }
    });
    return this.running;
  }
}

function errorText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}
