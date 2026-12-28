// Settings > Push to talk: which key is held to talk. Hidden in a build without voice.
import { settingsHelp } from "./settingsDetails";
import type { Call } from "./settings";
import { setTalkKey, talkKey, TALK_KEY_CHANGED, TALK_KEYS, type TalkKey } from "./voice/talkKey";

/** Whether this build has voice: one without it doesn't answer. */
export const hasVoice = async (call: Call): Promise<boolean> => call("voice_status").then(() => true, () => false);

/** The latest section's select. Settings builds the section once each time it opens; one listener
 *  keeps the newest select on a choice made elsewhere, and an older one is left to be freed. */
let current: HTMLSelectElement | null = null;
let listening = false;

export function talkKeySection(call: Call): HTMLElement {
  if (!listening) {
    listening = true;
    document.addEventListener(TALK_KEY_CHANGED, () => {
      if (current) current.value = talkKey();
    });
  }
  const el = document.createElement("section");
  el.setAttribute("aria-label", "Push to talk");
  el.hidden = true;

  const title = document.createElement("h2");
  title.textContent = "Push to talk";
  const select = document.createElement("select");
  select.setAttribute("aria-label", "Key to hold");
  for (const k of TALK_KEYS) {
    const option = document.createElement("option");
    option.value = k.key;
    option.textContent = k.label;
    select.append(option);
  }
  select.value = talkKey();
  select.onchange = () => setTalkKey(select.value as TalkKey);
  current = select;
  const field = document.createElement("label");
  field.className = "field";
  field.append("Key to hold", select);
  el.append(
    title,
    settingsHelp("In Push to talk, hold this key anywhere in Yoke to talk and let go to send. Pressing another key or clicking while you hold it sends nothing, and in the terminal the key is never Push to talk. While Fn is the key and Push to talk is on, Fn in Yoke doesn't open the emoji picker or dictation; in Send and Speak, and in other apps, Fn works as before."),
    field,
  );

  void hasVoice(call).then((has) => (el.hidden = !has));
  return el;
}
