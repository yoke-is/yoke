// For tests of a message box: a microphone whose recording holds a second of sound, so the words are
// whatever the test answers `voice_transcribe` with.
import { vi } from "vitest";

export function fakeMicrophone() {
  vi.stubGlobal("MediaRecorder", class extends EventTarget {
    state = "inactive";
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob([new Uint8Array(1000)]) }));
      this.dispatchEvent(new Event("stop"));
    }
  });
  vi.stubGlobal("OfflineAudioContext", class {
    async decodeAudioData() {
      return { numberOfChannels: 1, getChannelData: () => new Float32Array(16000).fill(0.2) };
    }
  });
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: async () => ({ getTracks: () => [] }) }, configurable: true });
}
