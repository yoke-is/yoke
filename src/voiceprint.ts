// Settings > Your voice: record a short sample once so Speak sends only what the owner says.
// The voiceprint is made and kept on this Mac (see src-tauri/src/voice/speaker.rs).
import { settingsHelp } from "./settingsDetails";
import type { Call } from "./settings";

interface VoiceprintInfo {
  /** Unix seconds. */
  enrolled_at: number;
}

export const PASSAGE =
  "Yoke, look at the failing build on main and tell me what broke. If it's the server test again, rerun it once, then file a bug with the log attached and send it to the team.";

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: (Node | string | null)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) if (c) el.append(c);
  return el;
}

function btn(label: string, onClick: () => void, cls = ""): HTMLButtonElement {
  const b = h("button", { type: "button", class: cls }, label);
  b.addEventListener("click", onClick);
  return b;
}

/** A recording in progress. Module-wide, so Settings closed and opened mid-recording shows it. */
let recordingNow: Promise<VoiceprintInfo> | null = null;

const message = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));

/** The saved sample, null when there is none yet. Fails in a build without voice. */
export async function readVoiceprint(call: Call): Promise<VoiceprintInfo | null> {
  await call("voice_status");
  return call<VoiceprintInfo | null>("voice_voiceprint");
}

/** The section, hidden in a build without voice. It keeps its own state across Settings redraws. */
export function voiceprintSection(call: Call): HTMLElement {
  const el = h("section", { class: "voiceprint" });
  el.hidden = true;
  let print: VoiceprintInfo | null = null;
  let recording = false;
  let status = "";

  const follow = async (run: Promise<VoiceprintInfo>) => {
    recording = true;
    status = "";
    draw();
    try {
      print = await run;
      status = "Saved. Speak now holds speech that isn't in your voice.";
    } catch (e) {
      status = message(e);
    }
    recording = false;
    draw();
  };

  const record = () => {
    const run = call<VoiceprintInfo>("voice_enroll");
    recordingNow = run;
    void run.finally(() => {
      if (recordingNow === run) recordingNow = null;
    }).catch(() => {});
    void follow(run);
  };

  const forget = async () => {
    try {
      await call("voice_forget");
      print = null;
      status = "Forgot your voice. Speak sends every voice it hears again.";
    } catch (e) {
      status = message(e);
    }
    draw();
  };

  function draw() {
    const when = print ? new Date(print.enrolled_at * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "";
    const parts: (Node | null)[] = [
      h("h2", {}, "Your voice"),
      settingsHelp("Record a short sample once, and Speak holds what it hears in other voices under a “Not you” note instead of sending it. Yoke compares each thing it hears with your sample on this Mac; the sample never leaves it. Remarks under a second are too short to tell apart and follow the usual rules."),
      recording
        ? h(
            "div",
            { class: "passage", role: "status" },
            h("p", { class: "help" }, "Read this aloud, as you'd talk to Yoke. Yoke stops once it has heard enough, within 30 seconds, and doesn't listen for messages meanwhile."),
            h("blockquote", {}, PASSAGE),
          )
        : null,
      print && !recording ? h("p", {}, `Recorded ${when}.`) : null,
      status && !recording ? h("p", { class: "notice" }, status) : null,
      h(
        "div",
        { class: "row" },
        recording ? h("button", { type: "button", disabled: "" }, "Listening…") : btn(print ? "Record again" : "Record my voice", record),
        print && !recording ? btn("Forget my voice", () => void forget(), "danger") : null,
      ),
    ];
    el.replaceChildren(...parts.filter((x): x is Node => x !== null));
  }

  void (async () => {
    try {
      print = await readVoiceprint(call);
      el.hidden = false;
      if (recordingNow) void follow(recordingNow);
      else draw();
    } catch {
      // No voice in this build.
    }
  })();
  return el;
}
