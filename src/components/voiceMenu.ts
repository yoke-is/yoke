// The "Read aloud" group of an agent's ⋯ menu: its voice (a submenu of the Mac's voices by
// accent) and its speed. Choices go to voices.json and apply from the next paragraph read.

import { render, state } from "../app";
import { button, h } from "../dom";
import { agentKey, defaultVoiceLabel, groupVoices, readAloudOffered, resolveSpeed, resolveVoice, SOURCE, SPEEDS, speedLabel } from "../voiceLogic";
import { ensureVoices, refreshVoices, setAgentSpeed, setAgentVoice, voicePreview, voices } from "../voices";
import { menuItem, menuNote } from "./rowMenu";

/** The agent whose Voice submenu is open, by its key. */
let openVoices: string | null = null;

function radio(el: HTMLElement, checked: boolean): HTMLElement {
  el.setAttribute("role", "menuitemradio");
  el.setAttribute("aria-checked", String(checked));
  return el;
}

/** Plays the fixed preview line; a click here leaves the menu open. */
function previewButton(label: string, voice: string | null, rate: number): HTMLElement | null {
  const play = voicePreview();
  if (!play) return null;
  const b = button("▶", () => play(voice, rate), "voice-preview");
  b.setAttribute("aria-label", label);
  b.setAttribute("title", label);
  return b;
}

/** The menu entries for the agent `cook` (shown as `shown`), or none when read-aloud isn't on
 *  offer: for a guest, with AI Enabled off, without Mac voices, or before a player can read. */
export function readAloudItems(project: string, cook: string, shown: string): HTMLElement[] {
  if (state.role === "guest" || !voicePreview()) return [];
  ensureVoices();
  const { choices, list, ai } = voices;
  if (!choices || !list?.length || !readAloudOffered(ai)) return [];
  const key = agentKey(project, cook);
  const own = choices.voices[SOURCE]?.agents[key];
  const ownSpeed = choices.speed.agents[key];
  const rate = resolveSpeed(choices, key);
  const current = resolveVoice(choices, key, list);
  const open = openVoices === key;

  const toggle = button(
    [h("span", { class: "menu-label" }, "Voice"), h("span", { class: "voice-current" }, current?.name ?? "Mac voice"), h("span", { class: "chev", "aria-hidden": "true" }, open ? "▾" : "▸")],
    () => {
      openVoices = open ? null : key;
      if (!open) void refreshVoices();
      render();
    },
    "voice-toggle",
  );
  toggle.setAttribute("role", "menuitem");
  toggle.setAttribute("aria-haspopup", "menu");
  toggle.setAttribute("aria-expanded", String(open));

  const items: HTMLElement[] = [menuNote("Read aloud"), toggle];
  if (open) {
    const sub = h("div", { class: "voice-sub", role: "menu", "aria-label": `Voice for ${shown}` });
    const pickVoice = (voice: string | null) => {
      openVoices = null;
      void setAgentVoice(project, cook, voice, shown);
    };
    const def = radio(menuItem(defaultVoiceLabel(choices, list), () => pickVoice(null)), !own);
    sub.append(h("div", { class: "voice-row" }, def, previewButton("Preview the default voice", null, rate)));
    for (const g of groupVoices(list)) {
      sub.append(h("span", { class: "menu-note voice-accent", role: "none" }, g.label));
      for (const v of g.voices) {
        const pick = radio(menuItem(v.name, () => pickVoice(v.id)), own === v.id);
        sub.append(h("div", { class: "voice-row" }, pick, previewButton(`Preview ${v.name}`, v.id, rate)));
      }
    }
    items.push(sub);
  }

  const chips = h("div", { class: "speed-chips", role: "group", "aria-label": `Speed for ${shown}` });
  const chip = (label: string, speed: number | null, checked: boolean) =>
    chips.append(radio(button(label, () => void setAgentSpeed(project, cook, speed, shown), "speed-chip"), checked));
  chip("Default", null, ownSpeed === undefined);
  for (const s of SPEEDS) chip(speedLabel(s), s, ownSpeed === s);
  items.push(h("span", { class: "menu-note", role: "none" }, "Speed"), chips);

  const play = voicePreview();
  if (play) items.push(menuItem("Test voice", () => play(current?.id ?? null, rate)));
  return items;
}
