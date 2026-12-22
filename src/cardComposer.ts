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
  /** Put words written for this card before back in the box, where they wait for Send. */
  handBack(words: string): void;
  /** Close it; its words, with any still being transcribed, come back for the card's draft. */
  release(): Promise<string>;
  destroy(): void;
}

export function cardComposer(opts: {
  project: string;
  card: string;
  epic: boolean;
  draft: string;
  /** Post the words; throwing hands them back to the box, which says why. */
  send: (words: string) => Promise<void>;
}): CardComposer {
  const about = `Message about this ${opts.epic ? "epic" : "task"}`;
  const vc: VoiceComposer = createVoiceComposer({
    placeholder: `${about}. @ an agent to ask it`,
    prefs: voicePrefs(() => opts.project),
    thread: () => opts.project,
    onlyOnScreen: true,
    standsBy: true,
    send: opts.send,
  });
  vc.el.classList.add("card-composer");
  const text = vc.el.querySelector<TextBox>(".vc-text")!;
  text.setAttribute("aria-label", about);
  // An update waits for the words in it, as for any draft.
  text.dataset.updateDraft = "";
  vc.controller.handBack(opts.draft);
  // An answer marked as room conversation counts against the box that was listening, which is
  // where the notice about it belongs.
  const before = chat.onRoomConversation;
  const heard = (id: string) => {
    if (id === opts.project && holdsVoice(vc.el)) vc.controller.noteRoomConversation();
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
