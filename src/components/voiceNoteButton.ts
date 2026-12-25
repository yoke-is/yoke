// The voice note control beside a message box. It draws itself on every change, without waiting
// for the view around it: a card's drawer only redraws when the Board decides to.
//
// While a note records, every control on screen shows its clock, Stop and Cancel, whichever box the
// note is for, so the microphone can be turned off from wherever the person is. When no control is
// on screen at all (the card's drawer closed, a view with no message box), the recording stops and
// the note is kept, as Stop would: the microphone is never on with no way to see it.
import { Mic, Square, X } from "lucide";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { cancelVoiceNote, onVoiceNote, startVoiceNote, stopVoiceNote, voiceNote, voiceOutcome } from "../voiceNote";
import { clockText, VOICE_NOTE_MAX_MS } from "../voiceNoteLogic";
import { icon, iconButton } from "./icons";
import { keptInLibrary } from "./libraryView";

const LIMIT = clockText(VOICE_NOTE_MAX_MS);
export const BOX_GONE = "Recording stopped when its message box closed. The note was kept.";

/** Which box the control serves now: the composer's changes with the project on screen. */
export interface VoiceTarget {
  key: string;
  project: Project;
  insert: (text: string) => void;
  /** Whether this person may add to the project's Library, which keeps the note. */
  mayRecord: boolean;
}

function draw(el: HTMLElement, said: HTMLElement, target: () => VoiceTarget | null) {
  const t = target();
  said.textContent = (t && voiceOutcome(t.key)) ?? "";
  said.hidden = !said.textContent;
  const n = voiceNote();
  const ph = n?.phase;
  const elsewhere = !!n && n.key !== t?.key;
  el.classList.toggle("elsewhere", elsewhere && (ph?.kind === "recording" || ph?.kind === "asking"));
  const cancel = () => iconButton(X, elsewhere ? "Cancel the voice note recording for another box" : "Cancel the voice note", cancelVoiceNote, "voice-note-cancel");
  const row = el.dataset.recording;
  delete el.dataset.recording;
  if (ph?.kind === "recording") {
    // The same recording's row stays as it is but for its clock, so a click or the focus on Stop
    // isn't lost each second.
    const drawn = JSON.stringify([n?.key, ph.started, t?.key]);
    el.dataset.recording = drawn;
    if (row === drawn) return void el.querySelector(".voice-note-clock")?.replaceChildren(`${clockText(Date.now() - ph.started)} / ${LIMIT}`);
    const clock = h("span", { class: "voice-note-clock", role: "timer", "aria-label": elsewhere ? "Recording a voice note for another box" : "Recording" }, `${clockText(Date.now() - ph.started)} / ${LIMIT}`);
    if (elsewhere) clock.title = "Recording a voice note for another message box. Its words go there.";
    // Said in words too: a clock in this box would otherwise read as this box's own note.
    const where = elsewhere ? h("span", { class: "voice-note-where", "aria-hidden": "true" }, whereText(n.key, t)) : "";
    return void el.replaceChildren(h("span", { class: "voice-note-dot", "aria-hidden": "true" }), clock, where, button([icon(Square, 13), "Stop"], () => stopVoiceNote(), "voice-note-stop"), cancel());
  }
  if (ph?.kind === "asking") return void el.replaceChildren(h("span", { class: "voice-note-state", role: "status" }, "Asking for the microphone…"), cancel());
  if (ph && !elsewhere) return void el.replaceChildren(h("span", { class: "voice-note-state", role: "status" }, ph.kind === "saving" ? "Keeping the note…" : `Transcribing on this Mac… ${Math.round((ph.done / Math.max(ph.of, 1)) * 100)}%`));
  if (!t || !t.mayRecord) return void el.replaceChildren();
  const mic = iconButton(Mic, "Record a voice note", () => {
    // The box may serve another project by now: record for the one it serves at the press.
    const at = target();
    if (at?.mayRecord) void startVoiceNote(at.key, at.project, at.insert, keptInLibrary);
  }, "voice-note-mic");
  // Another box's note is being kept or transcribed: one note at a time.
  mic.disabled = !!n;
  if (n) mic.title = "Another voice note is being kept. Try again in a moment.";
  el.replaceChildren(mic);
}

interface Shown {
  el: HTMLElement;
  redraw: () => void;
  /** Kept while off screen, for a control built once and put back later (the chat's composer). */
  lasting: boolean;
}

const controls = new Set<Shown>();
let watching = false;

/** A card behind an open canvas is on the page, but hidden. */
const inView = (el: HTMLElement) => el.isConnected && !el.closest("[hidden]");

function changed() {
  for (const c of [...controls]) {
    if (c.el.isConnected) c.redraw();
    else if (!c.lasting) controls.delete(c);
  }
  // Checked on each change, the recording's clock included: once a second while it records.
  if (voiceNote()?.phase.kind === "recording" && ![...controls].some((c) => inView(c.el))) stopVoiceNote(BOX_GONE);
}

export type VoiceNoteControl = HTMLElement & {
  /** Draws it again once the box it serves changes. */
  refresh: () => void;
  /** Why the last note has no transcript, or what went wrong: a line for the caller to place
   *  under the box, since a sentence doesn't fit the row of buttons. */
  said: HTMLElement;
};

/** Whose box a recording made elsewhere belongs to, as this box's control says it. */
function whereText(key: string, t: VoiceTarget | null | undefined): string {
  if (!key.startsWith("chat:")) return "for another card";
  if (t && key.startsWith(`chat:${t.project.id}\0`)) return t.key.includes("\0") ? "for another thread" : "for a thread";
  return t && key === `chat:${t.project.id}` ? "for the chat" : "for another chat";
}

/** The control for the box `target` names. `lasting` keeps it drawn across absences from the page,
 *  for a control its caller builds once and shows again later. */
export function voiceNoteButton(target: () => VoiceTarget | null, lasting = false): VoiceNoteControl {
  if (!watching) {
    watching = true;
    onVoiceNote(changed);
  }
  const said = h("p", { class: "voice-note-said", role: "status", hidden: "" });
  const redraw = () => draw(el, said, target);
  const el: VoiceNoteControl = Object.assign(h("span", { class: "voice-note" }), { refresh: redraw, said });
  controls.add({ el, redraw, lasting });
  redraw();
  return el;
}

/** For tests. */
export function resetVoiceNoteButtons() {
  controls.clear();
  watching = false;
}
