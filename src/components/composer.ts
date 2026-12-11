// The chat composer: the voice composer (listening bar, Send / Push to talk /
// Speak, Auto-send) plus @-mention autocomplete. There is one for the whole
// window, since it owns the microphone; each project keeps its own draft.

import { render, setMode, state } from "../app";
import { botSuggestions } from "../bots";
import { chat, sendMessage } from "../chat";
import { controlContext, withContext } from "../context";
import { h } from "../dom";
import type { Project } from "../logic";
import { completions, mentionables, mentionAt } from "../thread";
import { createVoiceComposer, type VoiceComposer } from "../voice/composer";

/** An autocomplete row; `insert` null means "open Settings" (an unset-up bot). */
interface Choice {
  insert: string | null;
  name: string;
  detail: string;
}

function choicesFor(query: string): Choice[] {
  const kitchens = completions(query, mentionables(state.projects)).map((c) => ({
    insert: `@${c.handle} `,
    name: `@${c.handle}`,
    detail: state.projects.find((x) => x.id === c.project)?.name ?? "",
  }));
  const bots = botSuggestions(query, chat.bots).map((s) =>
    s.kind === "alias" ? { insert: s.insert, name: `@${s.alias}`, detail: "Plow chat" } : { insert: null, name: "@grok", detail: s.label },
  );
  return [...kitchens, ...bots];
}

interface Built {
  wrap: HTMLElement;
  vc: VoiceComposer;
  text: HTMLTextAreaElement;
}

let built: Built | null = null;
let current: Project | null = null;
const drafts = new Map<string, string>();

export function composer(p: Project): HTMLElement {
  built ??= build();
  if (current?.id !== p.id) {
    if (current) {
      drafts.set(current.id, built.text.value);
      settleVoice(built.vc);
    }
    current = p;
    setDraft(built, drafts.get(p.id) ?? "");
    built.text.placeholder = `Message ${p.name}'s chief of staff — @ to ask another`;
    withContext(built.wrap.querySelector(".vc-box")!, controlContext(`Write to ${p.name}'s chief of staff`, p));
  }
  return built.wrap;
}

/** Forget drafts of projects that are gone. */
export function dropComposers(keep: Set<string>) {
  for (const id of drafts.keys()) if (!keep.has(id)) drafts.delete(id);
  if (current && !keep.has(current.id)) current = null;
}

/** Through the composer's own input path, so it resizes and its controller hears it. */
function setDraft(b: Built, text: string) {
  b.text.value = text;
  b.text.dispatchEvent(new Event("input"));
}

/**
 * Leaving a project mid-dictation: words spoken for it mustn't land in the next
 * one. A held push to talk is dropped, and Speak is muted while an utterance
 * may be under way (speech, a countdown, or an unsent draft, since a sentence
 * can pause); the mic button turns it back on. The draft swap cancels a countdown.
 */
function settleVoice(vc: VoiceComposer) {
  const v = vc.controller.view();
  vc.controller.pttAbandon();
  const midUtterance = v.speaking || v.countdown !== null || v.draft.trim() !== "";
  if (v.mode === "speak" && !v.muted && midUtterance) vc.controller.micButton();
}

function build(): Built {
  const vc = createVoiceComposer({
    // Throwing hands the words back to the composer, which shows why.
    send: async (text) => {
      const p = current;
      if (!p) throw { kind: "send", message: "No project is open." };
      const hadFocus = document.activeElement === b.text;
      // One send at a time: a second could race the first and swallow its handback.
      vc.setDisabled(true);
      let ok: boolean;
      try {
        ok = await sendMessage(p, text);
      } finally {
        vc.setDisabled(false);
        if (hadFocus) vc.focus();
      }
      if (ok) return;
      if (current?.id !== p.id) {
        // Switched away meanwhile: the words go back to their own project's draft,
        // and its thread says why when it's opened again.
        drafts.set(p.id, [text, drafts.get(p.id) ?? ""].filter(Boolean).join(" "));
        render();
        return;
      }
      const message = chat.sendError.get(p.id) ?? "It didn't send.";
      // The composer's banner says it; don't say it twice.
      chat.sendError.delete(p.id);
      render();
      throw { kind: "send", message };
    },
  });
  const text = vc.el.querySelector("textarea")!;
  const box = vc.el.querySelector<HTMLElement>(".vc-box")!;
  const list = h("ul", { class: "mentions", role: "listbox", hidden: "" });
  box.prepend(list);
  let choices: Choice[] = [];

  function hide() {
    choices = [];
    list.hidden = true;
  }
  function suggest() {
    const at = mentionAt(text.value, text.selectionStart ?? text.value.length);
    choices = at ? choicesFor(at.query) : [];
    list.replaceChildren(
      ...choices.map((c) => {
        const li = h("li", { role: "option" }, h("b", {}, c.name), " ", h("span", {}, c.detail));
        li.addEventListener("mousedown", (e) => {
          e.preventDefault();
          accept(c);
        });
        return li;
      }),
    );
    list.hidden = choices.length === 0;
  }
  function accept(c: Choice) {
    hide();
    if (c.insert === null) {
      setMode({ kind: "settings" });
      return;
    }
    const caret = text.selectionStart ?? text.value.length;
    const at = mentionAt(text.value, caret);
    if (!at) return;
    setDraft(b, text.value.slice(0, at.start) + c.insert + text.value.slice(caret));
    text.selectionStart = text.selectionEnd = at.start + c.insert.length;
    text.focus();
  }

  text.addEventListener("input", suggest);
  text.addEventListener("blur", hide);
  // Capture phase, so taking a suggestion runs before the composer's own Enter-to-send.
  vc.el.addEventListener(
    "keydown",
    (e) => {
      if (e.target !== text || e.isComposing) return;
      if (choices.length && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey))) {
        e.preventDefault();
        e.stopPropagation();
        accept(choices[0]);
      } else if (e.key === "Escape") {
        hide();
      }
    },
    true,
  );

  const b: Built = { wrap: h("div", { class: "composer-wrap" }, h("div", { class: "col" }, vc.el)), vc, text };
  return b;
}
