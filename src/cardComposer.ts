// The message box at the foot of a task's or epic's card: the chat's own composer (Send, the talk
// key and Speak), posting to the card's chat. One element for as long as its card is open, so a
// redraw of the card never takes it away mid-word.
import { chat } from "./chat";
import { holdsVoice, takeVoice } from "./voice/holder";
import { createVoiceComposer, type VoiceComposer } from "./voice/composer";
import type { TextBox } from "./voice/textBox";
import { voicePrefs } from "./voicePrefs";

export interface CardComposer {
  readonly card: string;
  el: HTMLElement;
  /** Hear the talk key now that the card is on the page. Speak waits for a click in the box: a card
   *  opened to read must not start listening, or post what the room says. */
  shown(): void;
  /** Add a voice note's words after what is in the box, where they wait for Send. */
  addWords(words: string): void;
  /** Put words written for this card before back in the box, where they wait for Send. */
  handBack(words: string): void;
  /** Close it; its words, with any still being transcribed, come back for the card's draft. */
  release(): Promise<string>;
  destroy(): void;
}

/** `words` after what was `had`. */
export const joined = (had: string | undefined, words: string) => (had?.trim() ? `${had.trimEnd()} ${words}` : words);

export function cardComposer(opts: {
  project: string;
  card: string;
  epic: boolean;
  draft: string;
  /** Post the words; throwing hands them back to the box, which says why. */
  send: (words: string) => Promise<void>;
  /** The voice note control, with the line that says how the last note went. */
  voiceNote?: (HTMLElement & { said: HTMLElement }) | null;
}): CardComposer {
  const about = `Message about this ${opts.epic ? "epic" : "task"}`;
  const vc: VoiceComposer = createVoiceComposer({
    placeholder: `${about}. @ an agent to ask it`,
    prefs: voicePrefs(() => opts.project),
    thread: () => opts.project,
    onlyOnScreen: true,
    standsBy: true,
    send: opts.send,
    tools: opts.voiceNote ? [opts.voiceNote] : [],
  });
  if (opts.voiceNote) vc.el.append(opts.voiceNote.said);
  vc.el.classList.add("card-composer");
  const text = vc.el.querySelector<TextBox>(".vc-text")!;
  text.setAttribute("aria-label", about);
  // An update waits for the words in it, as for any draft.
  text.dataset.updateDraft = "";
  vc.controller.handBack(opts.draft);
  // The chat's box may not have been built yet, so the card listens for these answers too.
  const before = chat.onRoomConversation;
  const heard = (id: string) => {
    if (id === opts.project) vc.noteRoomConversation();
    else before?.(id);
  };
  chat.onRoomConversation = heard;
  const forget = () => {
    if (chat.onRoomConversation === heard) chat.onRoomConversation = before;
  };
  return {
    card: opts.card,
    el: vc.el,
    shown() {
      if (vc.controller.view().mode !== "speak") takeVoice(vc.el);
      vc.refreshFront();
    },
    addWords(words) {
      text.value = joined(text.value, words);
      text.dispatchEvent(new Event("input"));
      vc.controller.waitForSend();
      // Focus also gives this box the voice, which the person may have taken to another by now.
      if (holdsVoice(vc.el)) text.focus();
    },
    handBack: (words) => vc.controller.handBack(words),
    async release() {
      forget();
      try {
        return await vc.controller.release();
      } finally {
        vc.destroy();
      }
    },
    destroy() {
      forget();
      vc.destroy();
    },
  };
}
