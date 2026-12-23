// The phone's own ears and voice: the yoke-voice plugin (src-tauri-ios/plugins/voice).

import { Channel, invoke } from "@tauri-apps/api/core";
import type { Heard, Voice } from "./talk";

export const phoneVoice: Voice = {
  start(on) {
    const onHeard = new Channel<Heard>();
    onHeard.onmessage = on;
    return invoke("plugin:yoke-voice|start", { onHeard });
  },
  stop: () => invoke<{ text: string }>("plugin:yoke-voice|stop").then((r) => r.text),
  cancel: () => invoke("plugin:yoke-voice|cancel"),
  speak: (text) => invoke("plugin:yoke-voice|speak", { text }),
  hush: () => invoke("plugin:yoke-voice|hush"),
};
