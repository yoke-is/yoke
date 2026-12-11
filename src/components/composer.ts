// The chat composer. Built once per project and reused across renders, so a
// re-render never drops what is being typed (or dictated).

import { setMode, state } from "../app";
import { botSuggestions } from "../bots";
import { chat, sendMessage } from "../chat";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { completions, mentionables, mentionAt } from "../thread";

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

/** What voice input (chunk 3) gets to work with. */
export interface ComposerApi {
  project: Project;
  /** Above the composer box: the listening bar goes here. */
  listenSlot: HTMLElement;
  /** In the composer's button row, left of Send: the input-mode controls go here. */
  controlsSlot: HTMLElement;
  getText(): string;
  setText(text: string): void;
  send(): Promise<boolean>;
}

let voiceMount: ((c: ComposerApi) => void) | null = null;

/** Voice input registers here; it's called once for each composer built. */
export function setVoiceMount(fn: (c: ComposerApi) => void) {
  voiceMount = fn;
}

const built = new Map<string, HTMLElement>();

export function composer(p: Project): HTMLElement {
  let el = built.get(p.id);
  if (!el) built.set(p.id, (el = build(p)));
  return el;
}

/** Forget composers of projects that are gone. */
export function dropComposers(keep: Set<string>) {
  for (const id of built.keys()) if (!keep.has(id)) built.delete(id);
}

function build(p: Project): HTMLElement {
  const text = h("textarea", { rows: "2", placeholder: `Message ${p.name}'s chief of staff — @ to ask another`, "aria-label": "Message" });
  const list = h("ul", { class: "mentions", role: "listbox", hidden: "" });
  const listenSlot = h("div", { class: "listen-slot" });
  const controlsSlot = h("div", { class: "controls-slot" });
  let sending = false;
  let choices: Choice[] = [];

  const send = async (): Promise<boolean> => {
    const body = text.value.trim();
    if (!body || sending) return false;
    sending = true;
    sendBtn.disabled = true;
    text.value = "";
    hide();
    const ok = await sendMessage(p, body);
    // Put the text back if it didn't go, unless something new was typed meanwhile.
    if (!ok && !text.value) text.value = body;
    sending = false;
    sendBtn.disabled = false;
    return ok;
  };
  const sendBtn = withContext(button("Send", () => void send(), "send"), controlContext("Send this message", p));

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
    if (c.insert === null) {
      hide();
      setMode({ kind: "settings" });
      return;
    }
    const caret = text.selectionStart ?? text.value.length;
    const at = mentionAt(text.value, caret);
    if (!at) return;
    const insert = c.insert;
    text.value = text.value.slice(0, at.start) + insert + text.value.slice(caret);
    text.selectionStart = text.selectionEnd = at.start + insert.length;
    hide();
    text.focus();
  }

  text.addEventListener("input", suggest);
  text.addEventListener("blur", hide);
  text.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (choices.length && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey))) {
      e.preventDefault();
      accept(choices[0]);
    } else if (e.key === "Escape") {
      hide();
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  });

  const box = withContext(
    h("div", { class: "composer" }, list, text, h("div", { class: "row" }, controlsSlot, h("span", { class: "spacer" }), sendBtn)),
    controlContext(`Write to ${p.name}'s chief of staff`, p),
  );
  voiceMount?.({ project: p, listenSlot, controlsSlot, getText: () => text.value, setText: (t) => (text.value = t), send });
  return h("div", { class: "composer-wrap" }, h("div", { class: "col" }, listenSlot, box));
}
