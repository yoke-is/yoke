// The voice note control beside a message box. It draws itself on every change, without waiting
// for the view around it: a card's drawer only redraws when the Board decides to.
import { Mic, Square, X } from "lucide";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { cancelVoiceNote, onVoiceNote, startVoiceNote, stopVoiceNote, voiceNote, voiceOutcome } from "../voiceNote";
import { clockText, VOICE_NOTE_MAX_MS } from "../voiceNoteLogic";
import { icon, iconButton } from "./icons";
import { keptInLibrary } from "./libraryView";

const LIMIT = clockText(VOICE_NOTE_MAX_MS);

/** Which box the control serves now: the composer's changes with the project on screen. */
export interface VoiceTarget {
  key: string;
  project: Project;
  insert: (text: string) => void;
}

function draw(el: HTMLElement, said: HTMLElement, target: () => VoiceTarget | null) {
  const t = target();
  said.textContent = (t && voiceOutcome(t.key)) ?? "";
  said.hidden = !said.textContent;
  if (!t) return void el.replaceChildren();
  const { key, project: p, insert } = t;
  const n = voiceNote();
  const mine = n?.key === key ? n : null;
  if (!mine) {
    const mic = iconButton(Mic, "Record a voice note", () => {
      // The box may serve another project by now: record for the one it serves at the press.
      const at = target() ?? { key, project: p, insert };
      void startVoiceNote(at.key, at.project, at.insert, keptInLibrary);
    }, "voice-note-mic");
    // Another box is recording: one note at a time.
    mic.disabled = !!n;
    if (n) mic.title = "A voice note is recording in another box.";
    el.replaceChildren(mic);
    return;
  }
  const ph = mine.phase;
  if (ph.kind === "asking") el.replaceChildren(h("span", { class: "voice-note-state", role: "status" }, "Asking for the microphone…"), iconButton(X, "Cancel the voice note", cancelVoiceNote, "voice-note-cancel"));
  else if (ph.kind === "recording")
    el.replaceChildren(
      h("span", { class: "voice-note-dot", "aria-hidden": "true" }),
      h("span", { class: "voice-note-clock", role: "timer", "aria-label": "Recording" }, `${clockText(Date.now() - ph.started)} / ${LIMIT}`),
      button([icon(Square, 13), "Stop"], stopVoiceNote, "voice-note-stop"),
      iconButton(X, "Cancel the voice note", cancelVoiceNote, "voice-note-cancel"),
    );
  else el.replaceChildren(h("span", { class: "voice-note-state", role: "status" }, ph.kind === "saving" ? "Keeping the note…" : `Transcribing on this Mac… ${Math.round((ph.done / Math.max(ph.of, 1)) * 100)}%`));
}

export type VoiceNoteControl = HTMLElement & {
  /** Draws it again once the box it serves changes. */
  refresh: () => void;
  /** Why the last note has no transcript, or what went wrong: a line for the caller to place
   *  under the box, since a sentence doesn't fit the row of buttons. */
  said: HTMLElement;
};

/** The control for the box `target` names. */
export function voiceNoteButton(target: () => VoiceTarget | null): VoiceNoteControl {
  const said = h("p", { class: "voice-note-said", role: "status", hidden: "" });
  const el: VoiceNoteControl = Object.assign(h("span", { class: "voice-note" }), { refresh: () => draw(el, said, target), said });
  let started = false;
  const redraw = () => {
    // A box drawn again leaves this element behind: it stops listening then.
    if (!el.isConnected && started) return void stop();
    draw(el, said, target);
  };
  const stop = onVoiceNote(redraw);
  draw(el, said, target);
  queueMicrotask(() => (started = true));
  return el;
}
