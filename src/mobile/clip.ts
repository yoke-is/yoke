// What goes with a message: a short video from the yoke-clip plugin (src-tauri-ios/plugins/clip),
// which records or picks it and makes it small enough to send, or a voice note's sound (note.ts).

import { invoke } from "@tauri-apps/api/core";
import { sizeLabel } from "../libraryLogic";

export interface Clip {
  /** What the app core calls it. */
  file: string;
  size: number;
  seconds: number;
  /** A voice note rather than a video. */
  sound?: boolean;
  /** Its first picture, as a data: address. */
  poster?: string;
}

export interface Clips {
  /** The one the person recorded or chose; null when they chose none. */
  pick(): Promise<Clip | null>;
  /** Sent or removed: the phone's copy can go. */
  drop(clip: Clip): void;
  /** Every video and voice note on the phone goes, a recording kept to try again too. */
  forget(): void;
}

export const phoneClips: Clips = {
  pick: () =>
    invoke<Clip>("plugin:yoke-clip|pick").catch((e: { code?: string; message?: string } | string) => {
      if (typeof e === "object" && e.code === "cancelled") return null;
      throw typeof e === "string" ? e : (e.message ?? "");
    }),
  drop: (clip) => void invoke("plugin:yoke-clip|drop", { file: clip.file }).catch(() => {}),
  forget: () => void invoke("plugin:yoke-clip|forget").catch(() => {}),
};

export const clipNoun = (clip: Clip) => (clip.sound ? "Voice note" : "Video");

/** "1:42 · 11.3 MB" */
export function clipFacts(clip: Clip): string {
  const s = Math.round(clip.seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} · ${sizeLabel(clip.size)}`;
}

/** The message for `words` and `clip`. The Mac knows the last line (`for_phone` in
 *  src-tauri/src/control/files.rs) and leaves its own path to the file out of what the phone shows. */
export function withClip(words: string, clip: Clip): string {
  return `${words}\n\n${clipNoun(clip)} from iPhone · ${clipFacts(clip)}`.trim();
}

/** What the Library calls it. */
export function clipName(at: Date, clip: Clip): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${clipNoun(clip)} from iPhone ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} at ${two(at.getHours())}.${two(at.getMinutes())}.${clip.sound ? "m4a" : "mp4"}`;
}
