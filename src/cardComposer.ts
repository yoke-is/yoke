// The message box at the foot of a task's or epic's card: the chat's own composer (Send, the talk
// key and Speak), posting to the card's chat. One element for as long as its card is open, so a
// redraw of the card never takes it away mid-word.
import { chat } from "./chat";
import { takeVoice } from "./voice/holder";
import { createVoiceComposer, type VoiceComposer } from "./voice/composer";
import type { MentionMenu } from "./components/mentionMenu";
import type { AgentIcon, Run, TextBox } from "./voice/textBox";
import { DRAFT_REPLACED } from "./voice/draftReplaced";
import { composing } from "./sendKey";
import { voicePrefs } from "./voicePrefs";

/** The project's @-names in the box: offered as they are typed, and drawn as pills. */
export interface CardMentions {
  marks: (draft: string) => Run[];
  agentIcon: AgentIcon;
  menu: (text: TextBox, box: HTMLElement) => MentionMenu;
}

export interface CardComposer {
  readonly card: string;
  el: HTMLElement;
  /** Hear the talk key now that the card is on the page. Speak waits for a click in the box: a card
   *  opened to read must not start listening, or post what the room says. */
  shown(): void;
  /** Put words written for this card before back in the box, where they wait for Send: ahead of
   *  what it has, or with `last` after it. */
  handBack(words: string, last?: boolean): void;
  /** Close it. `keep` has its words; those still being transcribed come back once they are in. */
  release(): Promise<string>;
  destroy(): void;
}

export function cardComposer(opts: {
  project: string;
  card: string;
  epic: boolean;
  draft: string;
  /** Told the box's words each time they change. */
  keep: (words: string) => void;
  /** Post the words; throwing hands them back to the box, which says why. */
  send: (words: string) => Promise<void>;
  mentions?: CardMentions;
}): CardComposer {
  const about = `Message about this ${opts.epic ? "epic" : "task"}`;
  const vc: VoiceComposer = createVoiceComposer({
    placeholder: `${about}. @ an agent to ask it`,
    prefs: voicePrefs(() => opts.project),
    thread: () => opts.project,
    onlyOnScreen: true,
    standsBy: true,
    send: (words) => opts.send(words),
    marks: opts.mentions?.marks,
    agentIcon: opts.mentions?.agentIcon,
  });
  vc.el.classList.add("card-composer");
  const text = vc.el.querySelector<TextBox>(".vc-text")!;
  text.setAttribute("aria-label", about);
  // An update waits for the words in it, as for any draft.
  text.dataset.updateDraft = "";
  const menu = opts.mentions?.menu(text, vc.el.querySelector<HTMLElement>(".vc-box")!);
  if (menu) {
    // Capture phase, so taking a suggestion runs before the composer's own Enter-to-send.
    vc.el.addEventListener("keydown", (e) => {
      if (e.target !== text) return;
      // The key that ends an input method's word is its own, as in the chat's box: it picks nothing,
      // and an Escape doesn't close the card.
      if (!composing(e)) menu.key(e);
      else if (!e.isComposing) e.stopPropagation();
    }, true);
    // A redraw around the card can blur the box and focus it again at once.
    text.addEventListener("blur", () => queueMicrotask(() => document.activeElement !== text && menu.hide()));
  }
  let listening = true;
  vc.controller.handBack(opts.draft);
  for (const change of ["input", DRAFT_REPLACED]) text.addEventListener(change, () => listening && opts.keep(text.value));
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
    handBack: (words, last) => vc.controller.handBack(words, last),
    async release() {
      forget();
      const typed = text.value;
      listening = false;
      try {
        const words = await vc.controller.release();
        return words.startsWith(typed) ? words.slice(typed.length).trim() : words;
      } finally {
        vc.destroy();
      }
    },
    destroy() {
      listening = false;
      forget();
      vc.destroy();
    },
  };
}
