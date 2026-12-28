// Browser preview of the voice composer: `npm run dev`, then open /dev/voice.html.
// The fake backend replays dev/voice-events.json, recorded from the real pipeline fed a WAV
// (`yoke-voice-probe wav FILE --realtime`). Query parameters:
//   mode=send|ptt|speak   starting mode           at=MS     replay instantly up to MS, then freeze
//   mic=denied|restricted|not-determined          nobuild=1 a build without the voice feature
//   unanswered=1          the mic prompt times out  model=0.4 show the first-run download at 40%
//   autosend=0            Auto-send off             hold=1    hold talk key (ptt)
//   nomodel=TEXT          the speech model can't be fetched, with TEXT as the reason
import type { MicAuth, VoiceBackend, VoiceEvent } from "../src/voice/backend";
import { createVoiceComposer } from "../src/voice/composer";
import { talkKey } from "../src/voice/talkKey";
import recorded from "./voice-events.json";

const q = new URLSearchParams(location.search);
const mic = (q.get("mic") ?? "authorized") as MicAuth;
const at = q.has("at") ? Number(q.get("at")) : null;
const events = recorded as (VoiceEvent & { t: number })[];

let listener: ((e: VoiceEvent) => void) | null = null;
let timers: number[] = [];
const emit = (e: VoiceEvent) => listener?.(e);

const backend: VoiceBackend = {
  async status() {
    if (q.has("nobuild")) throw { kind: "failed", message: "command voice_status not found" };
    return { available: true, mic, settings_link: mic === "denied", model_ready: true, model_loaded: true, listening: false };
  },
  async prepare() {
    if (q.has("nomodel")) throw { kind: "model", message: q.get("nomodel") };
  },
  async start() {
    if (q.has("unanswered")) throw { kind: "mic-unanswered", message: "The microphone prompt went unanswered. Click the mic to try again." };
    if (q.has("model")) {
      emit({ type: "model-progress", stage: "download", done: Number(q.get("model")) * 661_288_526, total: 661_288_526 });
      return new Promise<string>(() => {});
    }
    if (at !== null) {
      for (const e of events) if (e.t <= at) emit(e);
    } else {
      timers = events.map((e) => window.setTimeout(() => emit(e), e.t));
    }
    return "MacBook Pro Microphone";
  },
  async stop() {
    timers.forEach(clearTimeout);
    timers = [];
    emit({ type: "final", text: "" });
    return "";
  },
  async openSettings() {
    console.log("[voice-mock] open System Settings > Privacy > Microphone");
  },
  async onEvent(cb) {
    listener = cb;
    return () => (listener = null);
  },
};

const mode = q.get("mode") ?? "speak";
const store = new Map<string, string>([
  ["yoke.voice.mode", mode],
  ["yoke.voice.autoSend", q.get("autosend") === "0" ? "false" : "true"],
]);

const composer = createVoiceComposer({
  backend,
  prefs: { get: (k) => store.get(k) ?? null, set: (k, v) => void store.set(k, v) },
  placeholder: "Message AD, or @AP",
  send: (text) => {
    document.getElementById("sent")!.innerHTML = "";
    const b = document.createElement("b");
    b.textContent = "Sent: ";
    document.getElementById("sent")!.append(b, text);
    console.log(`[voice-mock] sent: ${text}`);
  },
});
document.getElementById("composer")!.append(composer.el);
(window as unknown as { composer: typeof composer }).composer = composer;

// The talk key as the browser would report it: Fn, or ⌘ or ⌥ by its side.
const held = { code: talkKey(), key: talkKey().replace(/(Left|Right)$/, "") };
// `hold=1`: press and keep holding the talk key (push to talk) once the composer is ready.
if (q.has("hold")) {
  setTimeout(() => window.dispatchEvent(new KeyboardEvent("keydown", held)), 50);
}
// `release=MS`: let go of the talk key that many ms after the hold began.
if (q.has("hold") && q.has("release")) {
  setTimeout(() => window.dispatchEvent(new KeyboardEvent("keyup", held)), 50 + Number(q.get("release")));
}
// Mirror the draft into the DOM so headless `--dump-dom` runs can read it.
setInterval(() => (document.body.dataset.draft = composer.controller.view().draft), 100);
