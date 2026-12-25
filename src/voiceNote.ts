// A voice note: recorded from the microphone beside a message box (the chat's, or a card's
// Discussion), kept in the project's Library as a recording, and transcribed on this Mac by the
// speech model talk-to-type uses. The note's pill and its transcript go into the box, for the
// person to read and fix before Send. One note records at a time, in the whole window.
import { call } from "./app";
import { blobToBase64 } from "./base64";
import { MAX_BYTES, type LibraryItem } from "./libraryLogic";
import { libraryRef } from "./libraryRefLogic";
import type { Project, UiError } from "./logic";
import { connectionPauseReason, connectionsRunning, onStop } from "./stopSignal";
import { noteHasMic } from "./voice/holder";
import { atCap, noteDraft, noteTitle, pcm16Base64, pieces, SPEECH_RATE, VOICE_NOTE_MAX_MS } from "./voiceNoteLogic";

export type VoicePhase =
  | { kind: "asking" }
  | { kind: "recording"; started: number }
  | { kind: "saving" }
  | { kind: "transcribing"; done: number; of: number };

export interface VoiceNote {
  /** Which box it belongs to: "chat:<project>" or "card:<project>:<bead>". */
  key: string;
  phase: VoicePhase;
}

/** What a box shows once its note is done or failed, until the next one starts. */
export interface VoiceOutcome {
  key: string;
  /** Said under the box: why there is no transcript, or what went wrong. */
  note: string;
}

/** About 30 minutes of speech in well under the Library's 25 MB. */
const BITS_PER_SECOND = 64_000;
const MIC_DENIED = "Yoke couldn't use the microphone. Allow it in System Settings → Privacy & Security → Microphone.";

const NO_RECORDER = "Yoke couldn't start recording. Try again.";

interface Live {
  key: string;
  project: Project;
  insert: (text: string) => void;
  kept?: (project: string, item: LibraryItem) => void;
  phase: VoicePhase;
  recorder?: MediaRecorder;
  stream?: MediaStream;
  chunks: Blob[];
  timer?: number;
  /** Cancelled, or ended by Stop: what was recorded is dropped. */
  dropped: boolean;
  /** Why it stopped without the person's Stop (the cap, its box gone), said once it is kept. */
  stoppedWhy: string | null;
}

let live: Live | null = null;
let outcome: VoiceOutcome | null = null;
const listeners = new Set<() => void>();

const changed = () => {
  noteHasMic(live?.phase.kind === "asking" || live?.phase.kind === "recording");
  for (const l of [...listeners]) l();
};

/** Calls `fn` whenever a note changes; returns the way to stop. */
export function onVoiceNote(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const voiceNote = (): VoiceNote | null => (live ? { key: live.key, phase: live.phase } : null);
export const voiceOutcome = (key: string): string | null => (outcome?.key === key ? outcome.note : null);

function finish(l: Live, note: string | null) {
  if (live === l) live = null;
  if (l.timer) clearInterval(l.timer);
  for (const t of l.stream?.getTracks() ?? []) t.stop();
  outcome = note ? { key: l.key, note } : null;
  changed();
}

/** Start recording a note for the box `key` in project `p`; `insert` puts its words in that box,
 *  and `kept` is told of the Library item once it is saved. */
export async function startVoiceNote(key: string, p: Project, insert: (text: string) => void, kept?: (project: string, item: LibraryItem) => void): Promise<void> {
  if (live) return;
  outcome = null;
  if (!connectionsRunning()) {
    outcome = { key, note: connectionPauseReason("recording") };
    return changed();
  }
  const l: Live = { key, project: p, insert, kept, phase: { kind: "asking" }, chunks: [], dropped: false, stoppedWhy: null };
  live = l;
  changed();
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    return finish(l, MIC_DENIED);
  }
  l.stream = stream;
  // Cancelled, or everything stopped, while macOS asked for the microphone.
  if (live !== l || l.dropped) return finish(l, null);
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, { audioBitsPerSecond: BITS_PER_SECOND });
    recorder.start(1000);
  } catch {
    return finish(l, NO_RECORDER);
  }
  l.recorder = recorder;
  recorder.addEventListener("dataavailable", (e) => e.data.size && l.chunks.push(e.data));
  recorder.addEventListener("stop", () => void save(l, recorder.mimeType || "audio/mp4"));
  const started = Date.now();
  l.phase = { kind: "recording", started };
  l.timer = window.setInterval(() => {
    if (atCap(started, Date.now())) {
      stopVoiceNote(`Recording stopped at the ${Math.round(VOICE_NOTE_MAX_MS / 60_000)}-minute limit.`);
    }
    changed();
  }, 1000);
  changed();
}

/** Stop recording and keep the note; `why`, when the person didn't press Stop, is said with it. */
export function stopVoiceNote(why?: string) {
  if (live?.recorder?.state !== "recording") return;
  live.stoppedWhy = why ?? null;
  live.recorder.stop();
}

/** Drop the note being recorded. */
export function cancelVoiceNote() {
  const l = live;
  if (!l) return;
  l.dropped = true;
  if (l.recorder?.state === "recording") l.recorder.stop();
  else if (l.phase.kind !== "saving" && l.phase.kind !== "transcribing") finish(l, null);
}

// One key stops everything: the microphone goes off and what was being recorded is dropped.
onStop(() => cancelVoiceNote());

async function save(l: Live, mime: string) {
  if (l.timer) clearInterval(l.timer);
  l.timer = undefined;
  for (const t of l.stream?.getTracks() ?? []) t.stop();
  if (l.dropped) return finish(l, null);
  const started = l.phase.kind === "recording" ? l.phase.started : Date.now();
  const length = Math.min(Date.now() - started, VOICE_NOTE_MAX_MS);
  const blob = new Blob(l.chunks, { type: mime });
  if (!blob.size) return finish(l, "Nothing was recorded.");
  if (blob.size > MAX_BYTES) return finish(l, "That note is too big for the Library (25 MB at most).");
  l.phase = { kind: "saving" };
  changed();
  let item: LibraryItem;
  try {
    item = await call<LibraryItem>("library_add", { id: l.project.id, item: { kind: "audio", title: noteTitle(length), mime, data: await blobToBase64(blob) } });
  } catch (e) {
    const m = (e as UiError)?.message;
    return finish(l, `Yoke couldn't keep the note in the Library${m ? `: ${m}` : "."}`);
  }
  l.kept?.(l.project.id, item);
  const ref = libraryRef(item.id);
  const { text, why } = await transcribe(l, blob);
  l.insert(noteDraft(ref, text));
  const said = [l.stoppedWhy, why].filter(Boolean).join(" ");
  finish(l, said || null);
}

/** The recording decoded to 16 kHz mono, as the speech model takes it. */
async function speechSamples(blob: Blob): Promise<Float32Array> {
  const data = await blob.arrayBuffer();
  const probe = new OfflineAudioContext(1, 1, SPEECH_RATE);
  const decoded = await probe.decodeAudioData(data);
  if (decoded.numberOfChannels === 1) return decoded.getChannelData(0);
  const out = new Float32Array(decoded.length);
  for (let c = 0; c < decoded.numberOfChannels; c++) {
    const ch = decoded.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += ch[i] / decoded.numberOfChannels;
  }
  return out;
}

/** The note's words, or why there are none. The note is kept either way. */
async function transcribe(l: Live, blob: Blob): Promise<{ text: string | null; why?: string }> {
  let samples: Float32Array;
  try {
    samples = await speechSamples(blob);
  } catch {
    return { text: null, why: "Kept without a transcript: Yoke couldn't read the recording." };
  }
  const cuts = pieces(samples);
  const words: string[] = [];
  for (let i = 0; i < cuts.length; i++) {
    if (!connectionsRunning()) return { text: null, why: "Kept without a transcript: everything was stopped." };
    l.phase = { kind: "transcribing", done: i, of: cuts.length };
    changed();
    try {
      const [a, b] = cuts[i];
      words.push(await call<string>("voice_transcribe", { pcm: pcm16Base64(samples.subarray(a, b)) }));
    } catch (e) {
      const err = e as UiError;
      // A build without the speech model has no such command.
      const why = err?.kind === "model" || err?.kind === "invalid" ? err.message : "This Yoke can't transcribe on this Mac.";
      return { text: null, why: `Kept without a transcript. ${why}` };
    }
  }
  const text = words.map((w) => w.trim()).filter(Boolean).join(" ");
  return text ? { text } : { text: null, why: "Kept without a transcript: no words were heard." };
}

/** For tests. */
export function resetVoiceNote() {
  if (live?.timer) clearInterval(live.timer);
  live = null;
  outcome = null;
  noteHasMic(false);
  listeners.clear();
}
