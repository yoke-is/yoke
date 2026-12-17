// Settings > Push to talk: which key is held to talk. Hidden in a build without voice.
import { settingsHelp } from "./settingsDetails";
import type { Call } from "./settings";
import { setTalkKey, talkKey, TALK_KEY_CHANGED, TALK_KEYS, type TalkKey } from "./voice/talkKey";

export function talkKeySection(call: Call): HTMLElement {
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
  // Built once while Settings is open; a choice made elsewhere still shows here. A section that
  // was on the page and has left it stops listening at the next change.
  let shown = false;
  const sync = () => {
    select.value = talkKey();
    if (select.isConnected) shown = true;
    else if (shown) document.removeEventListener(TALK_KEY_CHANGED, sync);
  };
  document.addEventListener(TALK_KEY_CHANGED, sync);
  const field = document.createElement("label");
  field.className = "field";
  field.append("Key to hold", select);
  el.append(
    title,
    settingsHelp("In Push to talk, hold this key anywhere in Yoke to talk and let go to send. Pressing another key or clicking while you hold it sends nothing, and in the terminal the key is never Push to talk. While Fn is the key and Push to talk is on, Fn in Yoke doesn't open the emoji picker or dictation; in Send and Speak, and in other apps, Fn works as before."),
    field,
  );

  call("voice_status").then(
    () => (el.hidden = false),
    () => {
      // No voice in this build.
    },
  );
  return el;
}
