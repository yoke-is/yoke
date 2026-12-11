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
import { SEND_FAILED, toVoiceError } from "../voice/backend";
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
  /** Says whose words are in the box while a project switch settles. */
  note: HTMLElement;
  vc: VoiceComposer;
  text: HTMLTextAreaElement;
}

let built: Built | null = null;
/** The project the composer writes to; lags `shown` while a switch settles. */
let current: Project | null = null;
let shown: Project | null = null;
let switching = false;
const drafts = new Map<string, string>();
/** Another composer (drag to chat) has the mic: this one is torn down until `unparkComposer`. */
let parked = false;

export function composer(p: Project): HTMLElement {
  if (parked) return h("div", { class: "composer-wrap" }, h("div", { class: "col" }, h("p", { class: "handoff note" }, "Writing in the selection’s chat…")));
  built ??= build();
  shown = p;
  if (!current) take(built, p);
  else if (current.id !== p.id && !switching) void switchTo(built);
  return built.wrap;
}

function take(b: Built, p: Project) {
  current = p;
  setDraft(b, drafts.get(p.id) ?? "");
  b.text.placeholder = `Message ${p.name}'s chief of staff — @ to ask another`;
  withContext(b.wrap.querySelector(".vc-box")!, controlContext(`Write to ${p.name}'s chief of staff`, p));
}

/**
 * Move the composer to the shown project. Words still being transcribed for the old
 * one go into its draft (the box is disabled meanwhile, briefly), then the new
 * project's draft comes in. Repeats if the user switched again while it settled.
 */
async function switchTo(b: Built) {
  switching = true;
  b.vc.setDisabled(true);
  try {
    while (current && shown && current.id !== shown.id) {
      const old = current;
      b.note.textContent = `Finishing what you said to ${old.name}…`;
      b.note.hidden = false;
      const words = await b.vc.controller.handOff();
      if (state.projects.some((x) => x.id === old.id)) drafts.set(old.id, words);
      take(b, shown);
    }
  } finally {
    switching = false;
    b.note.hidden = true;
    b.vc.setDisabled(false);
  }
}

/** Who has the mic while parked; only they can give it back. */
let owner: object | null = null;
/** Parks and unparks run one after another, each to the end, so the mic never has two holders. */
let micQueue: Promise<void> = Promise.resolve();

function queued(step: () => Promise<void>): Promise<void> {
  micQueue = micQueue.then(step).catch((e) => console.error("composer hand-over failed", e));
  return micQueue;
}

/**
 * Hand the mic to another composer (`by`): keep this one's words in its
 * project's draft (waiting for any still being transcribed), then tear it down
 * so two composers never listen or hear ⌘ at once. Resolves when the mic is free.
 */
export function parkComposer(by: object): Promise<void> {
  owner = by;
  return queued(async () => {
    if (parked) return;
    parked = true;
    // A project switch in progress still writes to the built composer.
    while (switching) await new Promise((r) => setTimeout(r, 50));
    const b = built;
    built = null;
    const p = current;
    current = null;
    render();
    if (!b) return;
    const words = await b.vc.controller.release();
    if (p && state.projects.some((x) => x.id === p.id)) drafts.set(p.id, words);
    b.vc.destroy();
  });
}

/**
 * Give the mic back: after `before` (the borrower letting go of it), the main
 * composer is built afresh, unless another borrower has parked it since.
 */
export function unparkComposer(by: object, before: () => Promise<void>): Promise<void> {
  return queued(async () => {
    await before();
    if (owner !== by || !parked) return;
    owner = null;
    parked = false;
    render();
  });
}

/** Forget drafts of projects that are gone. */
export function dropComposers(keep: Set<string>) {
  for (const id of drafts.keys()) if (!keep.has(id)) drafts.delete(id);
}

/** Through the composer's own input path, so it resizes and its controller hears it. */
function setDraft(b: Built, text: string) {
  b.text.value = text;
  b.text.dispatchEvent(new Event("input"));
}

function build(): Built {
  const vc = createVoiceComposer({
    // Throwing hands the words back to the composer, which shows why.
    send: async (text) => {
      const p = current;
      if (!p || !state.projects.some((x) => x.id === p.id)) throw { kind: "send", message: "That project was removed from Yoke." };
      // The controller sends one at a time.
      let ok = false;
      let failed: { error: unknown } | null = null;
      try {
        ok = await sendMessage(p, text);
      } catch (error) {
        failed = { error };
      }
      if (ok) return;
      if (current?.id !== p.id) {
        // Switched away meanwhile: the words go back to their own project's draft,
        // and its thread says why when it's opened again.
        if (failed) console.error("send failed", failed.error);
        if (state.projects.some((x) => x.id === p.id)) {
          drafts.set(p.id, [text, drafts.get(p.id) ?? ""].filter(Boolean).join(" "));
          if (failed && !chat.sendError.has(p.id)) chat.sendError.set(p.id, toVoiceError(failed.error, SEND_FAILED).message);
        }
        render();
        return;
      }
      if (failed) throw failed.error;
      const message = chat.sendError.get(p.id) ?? SEND_FAILED;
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

  const note = h("p", { class: "handoff note", hidden: "" });
  const b: Built = { wrap: h("div", { class: "composer-wrap" }, h("div", { class: "col" }, note, vc.el)), note, vc, text };
  return b;
}
