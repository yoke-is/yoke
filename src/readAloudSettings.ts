// Settings > Read aloud: whether Speak reads replies, the voice and speed every one is read with, and where to
// get better Mac voices. Shown only while AI Enabled is on.
import { settingsHelp } from "./settingsDetails";
import { AI_STATUS_EVENT, type AiStatus } from "./aiSettings";
import type { Call } from "./settings";
import { NATURAL_PREFERENCE_EVENT } from "./speech/naturalSpeaker";
import { setSpokenReplies, spokenReplies } from "./speech/playback";
import { groupVoices, hasAgentChoices, pickableVoices, resolveSpeed, SOURCE, SPEEDS, speedLabel, type MacVoice, type VoiceChoices } from "./voiceLogic";
import { VOICE_PREVIEW_CHANGED, voicePreview, voices } from "./voices";

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string>, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  el.append(...children);
  return el;
}

export function readAloudSection(call: Call): { element: HTMLElement; dispose: () => void } {
  const element = h("section", { "aria-label": "Read aloud" });
  element.hidden = true;
  let ai: Pick<AiStatus, "enabled"> | null = null;
  let choices: VoiceChoices | null = null;
  let list: MacVoice[] = [];
  let message = "";
  let disposed = false;
  let natural: boolean | null = null;
  let savingNatural = false;

  const onAi = (e: Event) => {
    ai = (e as CustomEvent<AiStatus>).detail;
    draw();
  };
  document.addEventListener(AI_STATUS_EVENT, onAi);
  // The read-aloud player may provide the preview after this section first draws.
  // Redraw only when the preview comes or goes, so a select in use isn't rebuilt under the person.
  let previewing = !!voicePreview();
  const onPreview = () => {
    if (disposed || previewing === !!voicePreview()) return;
    previewing = !previewing;
    draw();
  };
  document.addEventListener(VOICE_PREVIEW_CHANGED, onPreview);

  // Saves run one after another, so the last change made is the one kept.
  let saving: Promise<unknown> = Promise.resolve();
  const save = (change: Record<string, unknown>, what: string) => {
    saving = saving.then(async () => {
      try {
        choices = await call<VoiceChoices>("voices_set", { change });
        // The player reads the same store; keep it on the new choice.
        voices.choices = choices;
        message = "";
      } catch {
        message = `Couldn't save the default ${what}. It hasn't changed.`;
      }
      if (!disposed) draw();
    });
  };

  async function saveNatural(on: boolean) {
    savingNatural = true;
    draw();
    try {
      natural = await call<boolean>("tts_natural_preference", { on });
      document.dispatchEvent(new Event(NATURAL_PREFERENCE_EVENT));
      message = "";
    } catch {
      message = "Couldn't change natural voices.";
    } finally {
      savingNatural = false;
      if (!disposed) draw();
    }
  }

  function draw() {
    const play = voicePreview();
    const macControls = choices && list.length && play;
    element.hidden = ai?.enabled !== true || (!macControls && natural === null);
    if (element.hidden) return element.replaceChildren();
    const naturalVoice = h("input", {
      type: "checkbox", role: "switch", "aria-describedby": "read-aloud-natural-help",
    });
    naturalVoice.checked = natural === true;
    naturalVoice.disabled = savingNatural;
    naturalVoice.onchange = () => void saveNatural(naturalVoice.checked);
    const speakReplies = h("input", { type: "checkbox", role: "switch", "aria-describedby": "read-aloud-speak-help" });
    speakReplies.checked = spokenReplies();
    speakReplies.onchange = () => setSpokenReplies(speakReplies.checked);
    const header = [
      h("h2", {}, "Read aloud"),
      h("label", { class: "check" }, speakReplies, "Read replies aloud in Speak"),
      h("p", { class: "help", id: "read-aloud-speak-help" }, "Each reply read aloud uses credits. When this is off, replies arrive as text, and Listen still reads one when you press it."),
      ...(natural === null ? [] : [
        h("label", { class: "check" }, naturalVoice, "Use Google natural voice"),
        h("p", { class: "help", id: "read-aloud-natural-help" }, "Uses credits. Yoke sends the prepared reply text to Google to make audio. It removes code blocks, masks likely secrets and shortens recognized web addresses to the site name."),
      ]),
    ];
    const status = message ? [h("p", { role: "status" }, message)] : [];
    if (!choices || !play || !list.length) return element.replaceChildren(...header, ...status);
    const current = choices.voices[SOURCE]?.default ?? "";
    const rate = resolveSpeed(choices);

    const voice = h("select", { "aria-label": "Default voice", "aria-describedby": "read-aloud-voice-help" }, h("option", { value: "" }, "Mac voice (system setting)"));
    for (const g of groupVoices(list)) voice.append(h("optgroup", { label: g.label }, ...g.voices.map((v) => h("option", { value: v.id }, v.name))));
    voice.value = list.some((v) => v.id === current) ? current : "";
    voice.onchange = () => save({ kind: "voice", source: SOURCE, voice: voice.value || null }, "voice");
    const preview = h("button", { type: "button" }, "Preview");
    preview.onclick = () => play(voice.value || null, rate);

    const speed = h("select", { "aria-label": "Default reading speed" }, ...SPEEDS.map((s) => h("option", { value: String(s) }, speedLabel(s))));
    speed.value = String(rate);
    speed.onchange = () => save({ kind: "speed", speed: Number(speed.value) }, "speed");

    const open = h("button", { type: "button" }, "Open Spoken Content settings");
    open.onclick = () => void call("open_spoken_content").catch(() => {
      message = "Couldn't open System Settings. Open it from the Apple menu.";
      draw();
    });

    element.replaceChildren(
      ...header,
      h("p", { class: "help", id: "read-aloud-voice-help" }, natural ? "Choose a Mac voice for fallback and previews." : "Mac voices; text stays here. Uses credits."),
      h("label", { class: "field" }, "Default voice", h("div", { class: "row" }, voice, preview)),
      h("label", { class: "field" }, "Default reading speed", speed),
      ...(hasAgentChoices(choices) ? [h("p", { class: "help" }, "A voice or speed you picked for one agent is no longer used. Every agent uses these.")] : []),
      settingsHelp(natural
        ? "Mac voices read replies on this device. You can download Enhanced or Premium Mac voices in System Settings > Accessibility > Spoken Content > System Voice."
        : "Yoke reads replies with your Mac's built-in voices; the reply text stays on your Mac. Each reply read aloud uses credits. For more natural voices, download Enhanced or Premium voices in System Settings > Accessibility > Spoken Content > System Voice."),
      open,
      ...status,
    );
  }

  void Promise.allSettled([call<AiStatus>("ai_status"), call<VoiceChoices>("voices_get"), call<MacVoice[]>("tts_voices"), call<boolean>("tts_natural_preference")]).then(([a, c, l, n]) => {
    if (disposed) return;
    if (a.status === "fulfilled" && !ai) ai = a.value;
    if (c.status === "fulfilled") choices = c.value ?? { voices: {}, speed: { agents: {} } };
    // Shared with the player, which lists the Mac's voices only once: one downloaded since works.
    if (l.status === "fulfilled") voices.list = list = pickableVoices(l.value ?? []);
    if (n.status === "fulfilled" && typeof n.value === "boolean") natural = n.value;
    draw();
  });
  return { element, dispose: () => { disposed = true; document.removeEventListener(AI_STATUS_EVENT, onAi); document.removeEventListener(VOICE_PREVIEW_CHANGED, onPreview); } };
}
