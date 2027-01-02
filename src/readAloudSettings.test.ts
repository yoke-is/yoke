// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAloudSection } from "./readAloudSettings";
import { setSpokenReplies, spokenReplies } from "./speech/playback";
import { readAloudVoice, setVoicePreview, voices } from "./voices";

vi.mock("./app", () => ({ call: vi.fn(), render: vi.fn(), showNotice: vi.fn(), state: {} }));

const list = [
  { id: "com.apple.voice.compact.en-US.Samantha", name: "Samantha", language: "en-US", quality: "default", gender: "female" },
  { id: "com.apple.voice.enhanced.en-GB.Daniel", name: "Daniel", language: "en-GB", quality: "enhanced", gender: "male" },
  { id: "com.apple.siri.natural.en-US.Aaron", name: "Aaron", language: "en-US", quality: "premium", gender: "male" },
];

function fakeCall(enabled: boolean) {
  let choices = { voices: { system: { default: "com.apple.voice.compact.en-US.Samantha", agents: {} } }, speed: { agents: {} } } as any;
  return vi.fn(async (cmd: string, args?: any) => {
    if (cmd === "ai_status") return { enabled, active: enabled, balance_units: 100, units_per_credit: 1, problem: null };
    if (cmd === "tts_voices") return list;
    if (cmd === "voices_get") return choices;
    if (cmd === "voices_set") {
      const c = args.change;
      if (c.kind === "voice") choices = { ...choices, voices: { system: { ...choices.voices.system, default: c.voice } } };
      else choices = { ...choices, speed: { ...choices.speed, default: c.speed } };
      return choices;
    }
    if (cmd === "open_spoken_content") return null;
    throw new Error(`unexpected ${cmd}`);
  });
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("Settings > Read aloud", () => {
  beforeEach(() => setVoicePreview(vi.fn()));
  afterEach(() => setVoicePreview(null));

  it("is hidden while AI Enabled is off, and shown once it is on", async () => {
    const off = readAloudSection(fakeCall(false));
    await settle();
    expect(off.element.hidden).toBe(true);
    off.dispose();

    const on = readAloudSection(fakeCall(true));
    await settle();
    expect(on.element.hidden).toBe(false);
    expect(on.element.querySelector("h2")!.textContent).toBe("Read aloud");
    // Turning AI Enabled off in Credits hides it straight away.
    document.dispatchEvent(new CustomEvent("yoke-ai-status", { detail: { enabled: false } }));
    expect(on.element.hidden).toBe(true);
    on.dispose();
  });

  it("a voice downloaded since launch, once picked here, is the one replies are read in", async () => {
    // The player listed the Mac's voices before Daniel was there.
    voices.list = list.slice(0, 1);
    const s = readAloudSection(fakeCall(true));
    await settle();
    const voice = s.element.querySelector<HTMLSelectElement>('[aria-label="Default voice"]')!;
    voice.value = list[1].id;
    voice.dispatchEvent(new Event("change"));
    await settle();
    expect(readAloudVoice().voice).toBe(list[1].id);
    s.dispose();
  });

  it("says a voice or speed saved for one agent is no longer used, only to someone who has one", async () => {
    const text = async (saved: object) => {
      const call = fakeCall(true);
      const base = call.getMockImplementation()!;
      call.mockImplementation(async (cmd: string, args?: any) => (cmd === "voices_get" ? saved : base(cmd, args)));
      const s = readAloudSection(call);
      await settle();
      s.dispose();
      return s.element.textContent;
    };
    const notice = "A voice or speed you picked for one agent is no longer used.";
    expect(await text({ voices: { system: { agents: { "p/app": "dan" } } }, speed: { agents: {} } })).toContain(notice);
    expect(await text({ voices: {}, speed: { agents: { "p/app": 1.5 } } })).toContain(notice);
    expect(await text({ voices: { system: { default: "dan", agents: {} } }, speed: { default: 1.5, agents: {} } })).not.toContain(notice);
  });

  it("stays hidden while AI Enabled can't be read", async () => {
    const call = fakeCall(true);
    const base = call.getMockImplementation()!;
    call.mockImplementation(async (cmd: string, args?: any) => (cmd === "ai_status" ? Promise.reject(new Error("offline")) : base(cmd, args)));
    const s = readAloudSection(call);
    await settle();
    expect(s.element.hidden).toBe(true);
    s.dispose();
  });

  it("is hidden when nothing on this Mac can read aloud", async () => {
    setVoicePreview(null);
    const s = readAloudSection(fakeCall(true));
    await settle();
    expect(s.element.hidden).toBe(true);
    s.dispose();
  });

  it("offers the labelled Google opt-in without an available Mac voice list", async () => {
    setVoicePreview(null);
    const call = fakeCall(true);
    const base = call.getMockImplementation()!;
    call.mockImplementation(async (cmd: string, args?: any) => {
      if (cmd === "tts_voices") return [];
      if (cmd === "tts_natural_preference") return false;
      return base(cmd, args);
    });
    const s = readAloudSection(call);
    await settle();
    expect(s.element.hidden).toBe(false);
    const toggle = s.element.querySelector<HTMLInputElement>('[role="switch"][aria-describedby="read-aloud-natural-help"]')!;
    expect(toggle.closest("label")?.textContent).toBe("Use Google natural voice");
    expect(toggle.hasAttribute("aria-label")).toBe(false);
    s.dispose();
  });

  it("turns Speak's spoken replies off and on, and says what each does", async () => {
    setSpokenReplies(true);
    const s = readAloudSection(fakeCall(true));
    document.body.append(s.element);
    await settle();
    const toggle = s.element.querySelector<HTMLInputElement>('[role="switch"]')!;
    expect(toggle.closest("label")?.textContent).toBe("Read replies aloud in Speak");
    expect(toggle.checked).toBe(true);
    expect(s.element.querySelector(`#${toggle.getAttribute("aria-describedby")}`)?.textContent)
      .toBe("Each reply read aloud uses credits. When this is off, replies arrive as text, and Listen still reads one when you press it.");
    toggle.click();
    expect(spokenReplies()).toBe(false);
    s.dispose();
    const again = readAloudSection(fakeCall(true));
    document.body.replaceChildren(again.element);
    await settle();
    const off = again.element.querySelector<HTMLInputElement>('[role="switch"]')!;
    expect(off.checked).toBe(false);
    // The voices still serve Listen, so their settings stay.
    expect(again.element.querySelector('[aria-label="Default voice"]')).not.toBeNull();
    off.click();
    expect(spokenReplies()).toBe(true);
    again.dispose();
    again.element.remove();
  });

  it("saves the default voice and the default speed, and offers no Siri natural voices", async () => {
    const call = fakeCall(true);
    const s = readAloudSection(call);
    await settle();
    const voice = s.element.querySelector<HTMLSelectElement>('select[aria-label="Default voice"]')!;
    expect([...voice.options].map((o) => o.textContent)).toEqual(["Mac voice (system setting)", "Samantha", "Daniel"]);
    expect(voice.value).toBe("com.apple.voice.compact.en-US.Samantha");
    // No agent has a voice of its own, so nothing here sends anyone to an agent's ⋯ menu for one.
    expect(s.element.textContent).not.toContain("⋯");
    voice.value = "com.apple.voice.enhanced.en-GB.Daniel";
    voice.dispatchEvent(new Event("change"));
    await settle();
    expect(call).toHaveBeenCalledWith("voices_set", { change: { kind: "voice", source: "system", voice: "com.apple.voice.enhanced.en-GB.Daniel" } });

    const speed = s.element.querySelector<HTMLSelectElement>('select[aria-label="Default reading speed"]')!;
    expect(speed.value).toBe("1");
    speed.value = "1.25";
    speed.dispatchEvent(new Event("change"));
    await settle();
    expect(call).toHaveBeenCalledWith("voices_set", { change: { kind: "speed", speed: 1.25 } });
    expect(s.element.querySelector<HTMLSelectElement>('select[aria-label="Default reading speed"]')!.value).toBe("1.25");

    voice.value = "";
    voice.dispatchEvent(new Event("change"));
    await settle();
    expect(call).toHaveBeenLastCalledWith("voices_set", { change: { kind: "voice", source: "system", voice: null } });
    s.dispose();
  });

  it("previews the chosen default and opens Spoken Content for better Mac voices", async () => {
    const play = vi.fn();
    setVoicePreview(play);
    const call = fakeCall(true);
    const s = readAloudSection(call);
    await settle();
    const buttons = [...s.element.querySelectorAll("button")];
    buttons.find((b) => b.textContent === "Preview")!.click();
    expect(play).toHaveBeenCalledWith("com.apple.voice.compact.en-US.Samantha", 1);
    buttons.find((b) => b.textContent === "Open Spoken Content settings")!.click();
    expect(call).toHaveBeenCalledWith("open_spoken_content");
    expect(s.element.textContent).toContain("System Settings > Accessibility > Spoken Content > System Voice");
    // Each playback sends the relay a character count and spends credits, so the copy says so.
    expect(s.element.textContent).toContain("Yoke reads replies with your Mac's built-in voices; the reply text stays on your Mac. Each reply read aloud uses credits.");
    expect(s.element.textContent).not.toContain("Nothing leaves your Mac");
    s.dispose();
  });

  it("appears once the read-aloud player provides a voice preview", async () => {
    setVoicePreview(null);
    const s = readAloudSection(fakeCall(true));
    await settle();
    expect(s.element.hidden).toBe(true);
    setVoicePreview(vi.fn());
    expect(s.element.hidden).toBe(false);
    const drawn = s.element.querySelector("select");
    // Another preview doesn't rebuild the controls.
    setVoicePreview(vi.fn());
    expect(s.element.querySelector("select")).toBe(drawn);
    setVoicePreview(null);
    expect(s.element.hidden).toBe(true);
    // Closed, it no longer follows the preview.
    s.dispose();
    setVoicePreview(vi.fn());
    expect(s.element.hidden).toBe(true);
  });
});
