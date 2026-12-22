// One person in a call: made-up video (a flat colour) and audio (a tone), encrypted with a given key.
import { ExternalE2EEKeyProvider, Room } from "livekit-client";

const violations = [];
document.addEventListener("securitypolicyviolation", (e) => violations.push(`${e.effectiveDirective} ${e.blockedURI} ${e.sample || ""}`.trim()));
const notes = [];
let room, audio, policy;
const heard = new Map();

function worker() {
  try {
    return new Worker("/e2ee.worker.js", { type: "module" });
  } catch (e) {
    notes.push(`plain worker refused: ${e.name}`);
    policy ??= trustedTypes.createPolicy("yoke-markup", { createScriptURL: (u) => u });
    return new Worker(policy.createScriptURL("/e2ee.worker.js"), { type: "module" });
  }
}

window.call = {
  facts: () => ({
    secure: isSecureContext, rtc: typeof RTCPeerConnection, scriptTransform: typeof RTCRtpScriptTransform,
    insertable: typeof RTCRtpSender !== "undefined" && "createEncodedStreams" in RTCRtpSender.prototype,
    trustedTypes: typeof trustedTypes, agent: navigator.userAgent,
  }),
  notes: () => ({ notes, violations }),
  async join(url, pass, key) {
    if (room) await room.disconnect();
    heard.clear();
    const keyProvider = new ExternalE2EEKeyProvider();
    await keyProvider.setKey(Uint8Array.from(key).buffer);
    room = new Room({ encryption: { keyProvider, worker: worker() } });
    room.on("trackSubscribed", (track, _pub, who) => {
      const el = track.attach();
      el.muted = track.kind === "video";
      document.body.append(el);
      const h = heard.get(who.identity) ?? {};
      if (track.kind === "video") h.video = el;
      else {
        h.audioTrack = track;
        const meter = audio.createAnalyser();
        meter.fftSize = 4096;
        audio.createMediaStreamSource(new MediaStream([track.mediaStreamTrack])).connect(meter);
        h.meter = meter;
      }
      heard.set(who.identity, h);
    });
    room.on("disconnected", (reason) => notes.push(`disconnected ${reason}`));
    room.on("reconnecting", () => notes.push("reconnecting"));
    room.on("reconnected", () => notes.push("reconnected"));
    try {
      await room.setE2EEEnabled(true);
      await room.connect(url, pass, { maxRetries: 0 });
      return { ok: true, encrypted: room.isE2EEEnabled };
    } catch (e) {
      const why = `${e.name}: ${e.message}`;
      await room.disconnect().catch(() => {});
      return { ok: false, why };
    }
  },
  async send(colour, hz) {
    const canvas = Object.assign(document.createElement("canvas"), { width: 160, height: 120 });
    document.body.append(canvas);
    const g = canvas.getContext("2d");
    let n = 0;
    setInterval(() => { g.fillStyle = colour; g.fillRect(0, 0, 160, 120); g.fillStyle = "#000"; g.fillRect(n++ % 150, 0, 4, 4); }, 66);
    const tone = audio.createOscillator();
    tone.frequency.value = hz;
    const out = audio.createMediaStreamDestination();
    tone.connect(out);
    tone.start();
    try {
      await room.localParticipant.publishTrack(canvas.captureStream(15).getVideoTracks()[0], { source: "camera", simulcast: false, videoCodec: "vp8" });
      await room.localParticipant.publishTrack(out.stream.getAudioTracks()[0], { source: "microphone", dtx: false, red: false });
      return { ok: true };
    } catch (e) {
      return { ok: false, why: `${e.name}: ${e.message}` };
    }
  },
  /** What this person sees and hears of `who` right now. */
  async perceives(who) {
    const h = heard.get(who);
    if (!h) return null;
    const got = {};
    if (h.video?.videoWidth) {
      const c = Object.assign(document.createElement("canvas"), { width: 16, height: 12 });
      const g = c.getContext("2d");
      g.drawImage(h.video, 0, 0, 16, 12);
      got.rgb = [...g.getImageData(8, 8, 1, 1).data.slice(0, 3)];
      got.frames = h.video.getVideoPlaybackQuality?.().totalVideoFrames;
      got.at = h.video.currentTime;
    }
    if (h.meter) {
      const bins = new Float32Array(h.meter.frequencyBinCount);
      h.meter.getFloatFrequencyData(bins);
      let top = 0;
      bins.forEach((v, i) => { if (v > bins[top]) top = i; });
      got.db = Math.round(bins[top]);
      got.hz = Math.round((top * audio.sampleRate) / h.meter.fftSize);
      for (const s of (await h.audioTrack.receiver.getStats()).values())
        if (s.type === "inbound-rtp") got.audioPackets = s.packetsReceived;
    }
    return got;
  },
  pass: () => room.engine.token,
  state: () => room.state,
  leave: () => room.disconnect(),
};
document.querySelector("button").addEventListener("click", async () => {
  audio = new AudioContext();
  await Promise.race([audio.resume(), new Promise((r) => setTimeout(r, 5000))]);
  document.body.dataset.ready = audio.state;
});
