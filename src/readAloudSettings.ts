import { settingsHelp } from "./settingsDetails";
// Settings > Read aloud: the default voice and speed every agent follows unless its ⋯ menu
// picks its own, and where to get better Mac voices. Shown only while AI Enabled is on.
import { AI_STATUS_EVENT, type AiStatus } from "./aiSettings";
import type { Call } from "./settings";
import { groupVoices, pickableVoices, resolveSpeed, SOURCE, SPEEDS, speedLabel, type MacVoice, type VoiceChoices } from "./voiceLogic";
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
        // The agent menus read the same store; keep them on the new default.
        voices.choices = choices;
        message = "";
      } catch {
        message = `Couldn't save the default ${what}. It hasn't changed.`;
      }
      if (!disposed) draw();
    });
  };

  function draw() {
    const play = voicePreview();
    element.hidden = !choices || !list.length || !play || ai?.enabled !== true;
    if (element.hidden || !choices) return element.replaceChildren();
    const current = choices.voices[SOURCE]?.default ?? "";
    const rate = resolveSpeed(choices, "");

    const voice = h("select", { "aria-label": "Default voice" }, h("option", { value: "" }, "Mac voice (system setting)"));
    for (const g of groupVoices(list)) voice.append(h("optgroup", { label: g.label }, ...g.voices.map((v) => h("option", { value: v.id }, v.name))));
    voice.value = list.some((v) => v.id === current) ? current : "";
    voice.onchange = () => save({ kind: "voice", source: SOURCE, agent: null, voice: voice.value || null }, "voice");
    const preview = h("button", { type: "button" }, "Preview");
    preview.onclick = () => play!(voice.value || null, rate);

    const speed = h("select", { "aria-label": "Default reading speed" }, ...SPEEDS.map((s) => h("option", { value: String(s) }, speedLabel(s))));
    speed.value = String(rate);
    speed.onchange = () => save({ kind: "speed", agent: null, speed: Number(speed.value) }, "speed");

    const open = h("button", { type: "button" }, "Open Spoken Content settings");
    open.onclick = () => void call("open_spoken_content").catch(() => {
      message = "Couldn't open System Settings. Open it from the Apple menu.";
      draw();
    });

    element.replaceChildren(
      h("h2", {}, "Read aloud"),
      h("p", { class: "help" }, "Mac voices; text stays here. Uses credits."),
      h("label", { class: "field" }, "Default voice", h("div", { class: "row" }, voice, preview)),
      h("label", { class: "field" }, "Default reading speed", speed),
      settingsHelp("Yoke reads replies with your Mac's built-in voices; the reply text stays on your Mac. Each reply read aloud uses credits. For more natural voices, download Enhanced or Premium voices in System Settings > Accessibility > Spoken Content > System Voice."),
      open,
      settingsHelp("To give one agent its own voice or speed, use the ⋯ menu on its row."),
      ...(message ? [h("p", { role: "status" }, message)] : []),
    );
  }

  void Promise.allSettled([call<AiStatus>("ai_status"), call<VoiceChoices>("voices_get"), call<MacVoice[]>("tts_voices")]).then(([a, c, l]) => {
    if (disposed) return;
    if (a.status === "fulfilled" && !ai) ai = a.value;
    if (c.status === "fulfilled") choices = c.value ?? { voices: {}, speed: { agents: {} } };
    if (l.status === "fulfilled") list = pickableVoices(l.value ?? []);
    draw();
  });
  return { element, dispose: () => { disposed = true; document.removeEventListener(AI_STATUS_EVENT, onAi); document.removeEventListener(VOICE_PREVIEW_CHANGED, onPreview); } };
}
