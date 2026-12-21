// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { PASSAGE, voiceprintSection } from "./voiceprint";

const flush = () => new Promise((r) => setTimeout(r, 0));
const button = (el: HTMLElement, label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === label);

describe("Settings > Your voice", () => {
  it("is hidden in a build without voice", async () => {
    const call = vi.fn(async () => {
      throw { kind: "failed", message: "command voice_status not found" };
    }) as never;
    const el = voiceprintSection(call);
    await flush();
    expect(el.hidden).toBe(true);
  });

  it("records a voice while showing the passage, then offers to forget it", async () => {
    let finish: (v: unknown) => void = () => {};
    const calls: string[] = [];
    const call = vi.fn(async (cmd: string) => {
      calls.push(cmd);
      if (cmd === "voice_status") return { available: true };
      if (cmd === "voice_voiceprint") return null;
      if (cmd === "voice_enroll") return new Promise((r) => (finish = r));
      return null;
    }) as never;
    const el = voiceprintSection(call);
    await flush();
    expect(el.hidden).toBe(false);
    expect(button(el, "Forget my voice")).toBeUndefined();
    button(el, "Record my voice")!.click();
    await flush();
    expect(el.textContent).toContain(PASSAGE);
    expect(button(el, "Listening…")!.disabled).toBe(true);
    finish({ enrolled_at: 1_765_000_000 });
    await flush();
    expect(el.textContent).not.toContain(PASSAGE);
    expect(el.textContent).toContain("Saved.");
    expect(el.textContent).toContain("Recorded");
    expect(button(el, "Forget my voice")!.classList.contains("danger")).toBe(true);
    button(el, "Forget my voice")!.click();
    await flush();
    expect(calls).toContain("voice_forget");
    expect(button(el, "Record my voice")).toBeDefined();
    expect(el.textContent).toContain("Forgot your voice.");
  });

  it("opened again mid-recording, shows the recording and its result", async () => {
    let finish: (v: unknown) => void = () => {};
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "voice_status") return { available: true };
      if (cmd === "voice_voiceprint") return null;
      if (cmd === "voice_enroll") return new Promise((r) => (finish = r));
      return null;
    }) as never;
    const first = voiceprintSection(call);
    await flush();
    button(first, "Record my voice")!.click();
    await flush();
    const again = voiceprintSection(call);
    await flush();
    expect(again.textContent).toContain(PASSAGE);
    expect(button(again, "Record my voice")).toBeUndefined();
    finish({ enrolled_at: 1_765_000_000 });
    await flush();
    expect(again.textContent).toContain("Saved.");
  });

  it("shows why a recording failed and lets you try again", async () => {
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "voice_status") return { available: true };
      if (cmd === "voice_voiceprint") return null;
      if (cmd === "voice_enroll") throw { kind: "enroll", message: "Yoke heard 3 seconds of speech and needs 8." };
      return null;
    }) as never;
    const el = voiceprintSection(call);
    await flush();
    button(el, "Record my voice")!.click();
    await flush();
    await flush();
    expect(el.textContent).toContain("Yoke heard 3 seconds of speech and needs 8.");
    expect(button(el, "Record my voice")).toBeDefined();
  });
});
