// Talking in the phone's chat. Push to Talk: hold to record, let go to send. Speak: hands-free, a
// pause sends, and agents' replies are read aloud. The phone itself hears and speaks (the
// yoke-voice plugin); this decides when. The mic is never open while a reply is being read.

export type Heard =
  /** Everything heard so far in this recording. */
  | { kind: "words"; text: string }
  /** The recording ended by itself: the phone's recognizer gave up or, `interrupted`, a call came
   *  in or the app left the screen. */
  | { kind: "ended"; interrupted?: boolean };

export interface Voice {
  /** Opens the mic, asking for permission the first time. Settles once it is listening. */
  start(on: (h: Heard) => void): Promise<void>;
  /** Closes the mic; everything heard, once the phone has read the last of it. `interrupted`: a call
   *  came in, or the app left the screen, meanwhile. */
  stop(): Promise<{ text: string; interrupted: boolean }>;
  /** Closes the mic and drops what it heard, including a start still asking for permission. */
  cancel(): Promise<void>;
  /** Reads `text` aloud; settles when it is read, or was hushed. Rejects with the code
   *  "interrupted" when a call came in or the app left the screen. */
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
  /** The chat whose words were let go but not sent yet: what is typed there goes with them. */
  sending(): string | null;
  holdStart(): void;
  /** Let go: send what was said. */
  holdEnd(): void;
  /** The hold was broken off (the system took the touch): what was said goes in the text box. */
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

export interface TalkDeps {
  voice: Voice;
  /** The chat that is open, to send to it even once another is. */
  place(): string;
  send(place: string, text: string): void;
  /** Words that were heard but not sent: they go in the text box, for the person to decide. */
  keep(place: string, text: string): void;
  changed(): void;
  /** The mic opened because the person asked, not again by itself as Speak goes on. */
  used(): void;
  now?: () => number;
}

const INTERRUPTED = "Something else took the sound, so talking stopped. Nothing half said was sent.";
const HOLD = "Hold the button while you talk, and let go to send.";

/** What to say when the mic didn't open; `code` is the plugin's. */
export function startProblem(e: unknown): string {
  const code = codeOf(e);
  if (code === "mic_denied") return "Yoke can't use the microphone. Allow it in the iPhone's Settings, under Yoke.";
  if (code === "speech_denied") return "Yoke can't use speech recognition. Allow it in the iPhone's Settings, under Yoke.";
  if (code === "unsupported") return "This iPhone can't turn speech into words by itself in your language. The keyboard's microphone still works.";
  return "The microphone didn't start. Try again.";
}

const codeOf = (e: unknown) => (typeof e === "object" && e && "code" in e ? e.code : null);

export function createTalk(d: TalkDeps): Talk {
  const now = d.now ?? Date.now;
  let v: TalkView = { speak: false, phase: "idle", words: "", problem: null };
  /** Goes up whenever what is under way is dropped: an answer to an older turn counts for nothing. */
  let turn = 0;
  let heldAt: number | null = null;
  let pause: ReturnType<typeof setTimeout> | undefined;
  let queue: string[] = [];
  let quickEnds = 0;
  /** A recording being read to its end. A new start, or a reply read aloud, would cut it short, so they wait. */
  let stopping: Promise<unknown> | null = null;
  let sending: string | null = null;
  /** The mic was asked for, so it has to be closed. */
  let asked = false;
  /** The person pressed for the mic, and it hasn't opened since. */
  let pressed = false;

  const set = (over: Partial<TalkView>) => {
    v = { ...v, ...over };
    d.changed();
  };
  const quiet = () => clearTimeout(pause);

  /** End whatever is under way, closing the mic or the voice that has it. What was let go to be
   *  sent still is: `finish` has it. */
  function drop() {
    turn++;
    quiet();
    if (v.phase === "reading") d.voice.hush().catch(() => {});
    else if (asked) d.voice.cancel().catch(() => {});
    asked = false;
  }

  function setAside() {
    const words = v.words.trim();
    if (v.phase === "listening" && words) d.keep(d.place(), words);
  }

  /** The mic or the voice was taken away: everything stops, and nothing half said is sent. */
  function cutOff(problem: string) {
    setAside();
    drop();
    heldAt = null;
    queue = [];
    set({ speak: false, phase: "idle", words: "", problem });
  }

  async function open(on: (h: Heard) => void): Promise<boolean> {
    const mine = ++turn;
    set({ phase: "starting", words: "", problem: null });
    await stopping;
    if (mine !== turn) return false;
    asked = true;
    try {
      await d.voice.start((h) => mine === turn && on(h));
    } catch (e) {
      if (mine === turn) {
        asked = false;
        heldAt = null;
        queue = [];
        set({ speak: false, phase: "idle", problem: startProblem(e) });
      }
      return false;
    }
    if (mine !== turn) return false;
    if (pressed) d.used();
    pressed = false;
    set({ phase: "listening" });
    return true;
  }

  /** Close the mic and send what it heard, whatever happens meanwhile. False when something else took over. */
  async function finish(): Promise<boolean> {
    const mine = turn;
    const place = d.place();
    quiet();
    const seen = v.words;
    sending = place;
    set({ phase: "finishing" });
    asked = false;
    const stop = d.voice.stop().catch(() => ({ text: seen, interrupted: false }));
    stopping = stop;
    const { text, interrupted } = await stop;
    if (stopping === stop) stopping = null;
    const words = text.trim() || seen.trim();
    sending = null;
    if (words) d.send(place, words);
    d.changed();
    // Whatever waited for this message mustn't open the mic or read aloud now.
    if (interrupted && (v.speak || heldAt !== null)) {
      cutOff("Something else took the sound, so talking stopped.");
      return false;
    }
    if (mine !== turn) return false;
    turn++;
    set({ phase: "idle", words: "" });
    if (!words && !v.speak) set({ problem: "Yoke didn't hear any words." });
    return true;
  }

  /** Speak's round: read what waits, else listen. */
  async function next() {
    if (!v.speak) return;
    const text = queue.shift();
    if (text !== undefined) {
      const mine = ++turn;
      set({ phase: "reading", words: "" });
      await stopping;
      if (mine !== turn) return;
      const failed = await d.voice.speak(text).then(() => null, codeOf);
      if (mine !== turn) return;
      if (failed === "interrupted") return cutOff(INTERRUPTED);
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
      if (h.interrupted) return cutOff(INTERRUPTED);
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
    sending: () => sending,
    holdStart() {
      if (heldAt !== null) return;
      setAside();
      drop();
      queue = [];
      heldAt = now();
      pressed = true;
      v = { ...v, speak: false };
      void open((h) => {
        if (h.kind === "words") return set({ words: h.text });
        // Closed under the finger: what is said from now on isn't heard, so letting go must not send the rest.
        cutOff(h.interrupted ? INTERRUPTED : v.words.trim() ? "The microphone stopped. What it heard is in the text box." : "The microphone stopped. Try again.");
      });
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
      setAside();
      drop();
      set({ phase: "idle", words: "" });
    },
    toggleSpeak() {
      setAside();
      drop();
      heldAt = null;
      queue = [];
      quickEnds = 0;
      pressed = !v.speak;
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
      setAside();
      drop();
      set({ speak: false, phase: "idle", words: "", problem: null });
    },
  };
}
