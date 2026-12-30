// A voice note for the chat: tap Record, talk, tap Stop. The sound goes to the Mac as a file and the
// words the phone made of it as the message. One that stops in any other way is kept with the message
// not sent yet, for the person to send or remove: nothing half said goes by itself.

import type { Clip } from "./clip";
import { startProblem, type Heard } from "./talk";

export interface Kept extends Clip {
  /** What the phone heard; empty when it couldn't make words of it. */
  text: string;
  /** A call came in, or the app left the screen, before it was asked for. */
  interrupted: boolean;
  /** That was because the phone had no room for the rest. */
  full?: boolean;
}

export interface Recorder {
  /** Opens the mic, asking for permission the first time. Settles once it is recording. */
  note(on: (h: Heard) => void): Promise<void>;
  /** Closes the mic, and answers with what it recorded, also when that ended by itself. */
  keep(): Promise<Kept>;
  /** Closes the mic and deletes what it recorded, including a start still asking for permission. */
  discard(): Promise<void>;
}

export interface NoteView {
  phase: "idle" | "starting" | "recording" | "finishing";
  words: string;
  /** How long it has recorded. */
  ms: number;
}

export interface Note {
  view(): NoteView;
  start(): void;
  /** Done: send it. */
  stop(): void;
  /** Done, but not to be sent yet. */
  hold(): void;
  /** The chat closed, or the app went to the background. */
  off(): void;
  /** The phone left its Mac: whatever is recorded goes. */
  drop(): void;
}

/** The longest note. At about 6 KB a second it stays well under the 20 MB the Mac takes. */
export const NOTE_MAX_MS = 30 * 60_000;

export interface NoteDeps {
  recorder: Recorder;
  /** The chat that is open: a note goes to the one it was started in. */
  place(): string;
  send(place: string, note: Kept): void;
  /** Not sent. `why`: what stopped it, when the person didn't. */
  keep(place: string, note: Kept, why?: string): void;
  /** The phone's copy can go. */
  remove(note: Kept): void;
  problem(place: string, text: string): void;
  changed(): void;
  now?: () => number;
}

export function createNote(d: NoteDeps): Note {
  const now = d.now ?? Date.now;
  let phase: NoteView["phase"] = "idle";
  let words = "";
  let since = 0;
  let place = "";
  /** Goes up with each start and end, so what an older note reports counts for nothing. */
  let turn = 0;
  let clock: ReturnType<typeof setInterval> | undefined;

  function idle() {
    turn++;
    clearInterval(clock);
    phase = "idle";
    words = "";
    d.changed();
  }

  async function finish(then: (note: Kept) => void) {
    clearInterval(clock);
    phase = "finishing";
    d.changed();
    const at = place;
    const mine = turn;
    try {
      const note = await d.recorder.keep();
      if (mine !== turn) return d.remove(note);
      idle();
      then(note);
    } catch {
      if (mine !== turn) return;
      idle();
      d.problem(at, "Nothing was recorded. Try again.");
    }
  }

  /** `why`: when the recorder didn't stop by itself. */
  function cutShort(why?: string) {
    const at = place;
    if (phase === "recording") void finish((note) => d.keep(at, note, why ?? cut(note)));
  }

  return {
    view: () => ({ phase, words, ms: phase === "recording" ? now() - since : 0 }),
    async start() {
      if (phase !== "idle") return;
      const mine = ++turn;
      place = d.place();
      const at = place;
      phase = "starting";
      d.changed();
      /** It ended before the page heard that it had started. */
      let ended = false;
      try {
        await d.recorder.note((h) => {
          if (mine !== turn) return;
          if (h.kind === "words") {
            words = h.text;
            return d.changed();
          }
          ended = true;
          cutShort();
        });
      } catch (e) {
        if (mine !== turn) return;
        idle();
        return d.problem(at, startProblem(e));
      }
      if (mine !== turn) return;
      phase = "recording";
      since = now();
      if (ended) return cutShort();
      clock = setInterval(() => {
        if (now() - since >= NOTE_MAX_MS) return cutShort("That's 30 minutes, the longest a voice note can be.");
        d.changed();
      }, 250);
      d.changed();
    },
    stop() {
      const at = place;
      // Cut off just before the tap: the person hasn't heard that the end is missing.
      if (phase === "recording") void finish((note) => (note.interrupted ? d.keep(at, note, cut(note)) : d.send(at, note)));
    },
    hold() {
      const at = place;
      if (phase === "recording") return void finish((note) => d.keep(at, note, note.interrupted ? cut(note) : undefined));
      if (phase === "starting") giveUp();
    },
    off() {
      if (phase === "starting") giveUp();
      cutShort("Recording stopped when you left the chat.");
    },
    drop() {
      if (phase !== "idle") giveUp();
    },
  };

  function giveUp() {
    d.recorder.discard().catch(() => {});
    idle();
  }
}

const cut = (note: Kept) =>
  note.full ? "The phone has no room for more, so recording stopped there." : "Something else took the sound, so recording stopped there.";

/** "0:07", "12:30" */
export function noteClock(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
