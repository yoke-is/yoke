// Voice settings for the project the words go to. A project this Mac joined keeps its own Auto-send,
// off until the person turns it on there, so what they say near someone else's project isn't sent
// by a pause. Everything else is one setting for the Mac.

import { state } from "./app";
import { isGuestIn } from "./role";
import { localPrefs } from "./voice/composer";
import { AUTO_KEY, MODE_KEY, type Prefs } from "./voice/controller";

export function voicePrefs(project: () => string | undefined): Prefs {
  const joined = (key: string) => {
    const id = project();
    return key === AUTO_KEY && state.role === "host" && isGuestIn(id) ? `${AUTO_KEY}.${id}` : null;
  };
  return {
    get: (key) => {
      const own = joined(key);
      return own ? localPrefs.get(own) ?? "false" : localPrefs.get(key);
    },
    set: (key, value) => localPrefs.set(joined(key) ?? key, value),
  };
}

/** Whether Speak or Push to talk is on. */
export const voiceOn = () => ["speak", "ptt"].includes(localPrefs.get(MODE_KEY) ?? "");
