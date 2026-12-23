// Talking in the phone's chat. Push to Talk: hold to record, let go to send. Speak: hands-free, a
// pause sends, and agents' replies are read aloud. The phone itself hears and speaks (the
// yoke-voice plugin); this decides when. The mic is never open while a reply is being read.

export type Heard =
  /** Everything heard so far in this recording. */
  | { kind: "words"; text: string }
  /** The recording ended by itself: a call came in, or the phone's recognizer gave up. */
  | { kind: "ended" };

export interface Voice {
  /** Opens the mic, asking for permission the first time. Settles once it is listening. */
  start(on: (h: Heard) => void): Promise<void>;
  /** Closes the mic; everything heard. */
  stop(): Promise<string>;
  /** Closes the mic and drops what it heard, including a start still asking for permission. */
  cancel(): Promise<void>;
  /** Reads `text` aloud; settles when it is read, or was hushed. */
  speak(text: string): Promise<void>;
  hush(): Promise<void>;
}

export interface TalkView {
  /** Speak is on. */
  speak: boolean;
  phase: "idle" | "starting" | "listening" | "finishing" | "reading";
  /** What was heard so far. */
  words: string;
  problem: string | null;
}

export interface Talk {
  view(): TalkView;
  holdStart(): void;
  /** Let go: send what was said. */
  holdEnd(): void;
  /** The hold was broken off (the system took the touch): send nothing. */
  holdCancel(): void;
  toggleSpeak(): void;
  /** An agent's new reply, in the pieces it is read in. Read only while Speak is on. */
  reply(pieces: string[]): void;
  /** Everything off: the chat closed, or the app went to the background. */
  off(): void;
}

/** How long a pause in Speak is before what was said is sent. */
export const PAUSE_MS = 2_000;
/** A press shorter than this is a tap, not talk. */
export const TAP_MS = 300;
/** Speak stops trying once the mic ended by itself this many times with nothing heard in between, */
export const ENDS_MAX = 3;
/** each after less than this. A quiet room ends a recording too, but not at once. */
export const QUICK_END_MS = 3_000;

const HOLD = "Hold the button while you talk, and let go to send.";

/** What to say when the mic didn't open; `code` is the plugin's. */
export function startProblem(e: unknown): string {
  const code = typeof e === "object" && e && "code" in e ? e.code : null;
  if (code === "mic_denied") return "Yoke can't use the microphone. Allow it in the iPhone's Settings, under Yoke.";
  if (code === "speech_denied") return "Yoke can't use speech recognition. Allow it in the iPhone's Settings, under Yoke.";
  if (code === "unsupported") return "This iPhone can't turn speech into words by itself in your language. The keyboard's microphone still works.";
  return "The microphone didn't start. Try again.";
}

export function createTalk(d: { voice: Voice; send: (text: string) => void; changed: () => void; now?: () => number }): Talk {
  const now = d.now ?? Date.now;
  let v: TalkView = { speak: false, phase: "idle", words: "", problem: null };
  /** Goes up whenever what is under way is dropped: an answer to an older turn counts for nothing. */
  let turn = 0;
  let heldAt: number | null = null;
  let pause: ReturnType<typeof setTimeout> | undefined;
  let queue: string[] = [];
  let quickEnds = 0;

  const set = (over: Partial<TalkView>) => {
    v = { ...v, ...over };
    d.changed();
  };
  const quiet = () => clearTimeout(pause);

  /** Drop whatever is under way, closing the mic or the voice that has it. */
  function drop() {
    turn++;
    quiet();
    if (v.phase === "reading") d.voice.hush().catch(() => {});
    else if (v.phase !== "idle") d.voice.cancel().catch(() => {});
  }

  async function open(on: (h: Heard) => void): Promise<boolean> {
    const mine = ++turn;
    set({ phase: "starting", words: "", problem: null });
    try {
      await d.voice.start((h) => mine === turn && on(h));
    } catch (e) {
      if (mine === turn) {
        heldAt = null;
        queue = [];
        set({ speak: false, phase: "idle", problem: startProblem(e) });
      }
      return false;
    }
    if (mine !== turn) return false;
    set({ phase: "listening" });
    return true;
  }

  /** Close the mic and send what it heard. False when something else took over meanwhile. */
  async function finish(): Promise<boolean> {
    const mine = turn;
    quiet();
    const seen = v.words;
    set({ phase: "finishing" });
    const words = (await d.voice.stop().catch(() => seen)).trim() || seen.trim();
    if (mine !== turn) return false;
    turn++;
    set({ phase: "idle", words: "" });
    if (words) d.send(words);
    else if (!v.speak) set({ problem: "Yoke didn't hear any words." });
    return true;
  }

  /** Speak's round: read what waits, else listen. */
  async function next() {
    if (!v.speak) return;
    const text = queue.shift();
    if (text !== undefined) {
      const mine = ++turn;
      set({ phase: "reading", words: "" });
      await d.voice.speak(text).catch(() => {});
      if (mine !== turn) return;
      set({ phase: "idle" });
      return next();
    }
    const from = now();
    await open((h) => {
      if (h.kind === "words") {
        if (h.text === v.words) return;
        quickEnds = 0;
        set({ words: h.text });
        quiet();
        if (h.text.trim()) pause = setTimeout(sendThenNext, PAUSE_MS);
        return;
      }
      if (v.words.trim()) return sendThenNext();
      quickEnds = now() - from < QUICK_END_MS ? quickEnds + 1 : 0;
      turn++;
      if (quickEnds >= ENDS_MAX) {
        quickEnds = 0;
        return set({ speak: false, phase: "idle", problem: "The microphone keeps stopping, so Speak is off." });
      }
      set({ phase: "idle" });
      void next();
    });
  }

  const sendThenNext = () => void finish().then((done) => (done ? next() : undefined));

  return {
    view: () => v,
    holdStart() {
      if (heldAt !== null) return;
      drop();
      queue = [];
      heldAt = now();
      v = { ...v, speak: false };
      // A recording that ends under the finger keeps its words for the release.
      void open((h) => h.kind === "words" && set({ words: h.text }));
    },
    holdEnd() {
      if (heldAt === null) return;
      const short = now() - heldAt < TAP_MS;
      heldAt = null;
      // Let go before the mic was open, as while the phone asked for permission: nothing was said.
      if (short || v.phase !== "listening") {
        drop();
        return set({ phase: "idle", words: "", problem: HOLD });
      }
      void finish();
    },
    holdCancel() {
      if (heldAt === null) return;
      heldAt = null;
      drop();
      set({ phase: "idle", words: "" });
    },
    toggleSpeak() {
      drop();
      heldAt = null;
      queue = [];
      quickEnds = 0;
      set({ speak: !v.speak, phase: "idle", words: "", problem: null });
      void next();
    },
    reply(pieces) {
      if (!v.speak || !pieces.length) return;
      queue.push(...pieces);
      // Someone who is mid-sentence is heard out first; `next` reads it after.
      if ((v.phase !== "listening" && v.phase !== "starting") || v.words.trim()) return;
      drop();
      void next();
    },
    off() {
      heldAt = null;
      queue = [];
      if (v.phase === "idle" && !v.speak && !v.problem) return;
      drop();
      set({ speak: false, phase: "idle", words: "", problem: null });
    },
  };
}
