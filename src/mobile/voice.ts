// The phone's own ears and voice, and its recorder: the yoke-voice plugin (src-tauri-ios/plugins/voice).

import { Channel, invoke } from "@tauri-apps/api/core";
import type { Kept, Recorder } from "./note";
import type { Heard, Voice } from "./talk";

function listen(command: string, on: (h: Heard) => void): Promise<void> {
  const onHeard = new Channel<Heard>();
  onHeard.onmessage = on;
  return invoke(`plugin:yoke-voice|${command}`, { onHeard });
}

export const phoneRecorder: Recorder = {
  note: (on) => listen("note", on),
  keep: async () => ({ ...(await invoke<Kept>("plugin:yoke-voice|keep")), sound: true }),
  discard: () => invoke("plugin:yoke-voice|discard"),
};

export const phoneVoice: Voice = {
  start: (on) => listen("start", on),
  stop: () => invoke("plugin:yoke-voice|stop"),
  cancel: () => invoke("plugin:yoke-voice|cancel"),
  speak: (text) => invoke("plugin:yoke-voice|speak", { text }),
  hush: () => invoke("plugin:yoke-voice|hush"),
};
