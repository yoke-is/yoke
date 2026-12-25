// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
vi.mock("../app", () => ({ call: (...a: unknown[]) => call(...a) }));
vi.mock("./libraryView", () => ({ keptInLibrary: vi.fn() }));

import { observeStop } from "../stopSignal";
import { cancelVoiceNote, resetVoiceNote, voiceNote, voiceOutcome } from "../voiceNote";
import { resetVoiceNoteButtons, voiceNoteButton, type VoiceTarget } from "./voiceNoteButton";
import type { Project } from "../logic";

const site = { id: "P1", name: "Site" } as Project;
const other = { id: "P2", name: "Other" } as Project;

class FakeRecorder extends EventTarget {
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/mp4";
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    const e = new Event("dataavailable") as Event & { data: Blob };
    e.data = new Blob([new Uint8Array(1000)], { type: "audio/mp4" });
    this.dispatchEvent(e);
    this.dispatchEvent(new Event("stop"));
  }
}
class FakeOffline {
  async decodeAudioData() {
    const ch = new Float32Array(5 * 16000).fill(0.2);
    return { numberOfChannels: 1, length: ch.length, getChannelData: () => ch };
  }
}
const track = { stop: vi.fn() };

async function settle() {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
}

const box = (key: string, p: Project, insert = vi.fn(), mayRecord = true): VoiceTarget => ({ key, project: p, insert, mayRecord });
const named = (el: HTMLElement, name: string) => [...el.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === name || b.textContent === name) as HTMLButtonElement | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  resetVoiceNote();
  resetVoiceNoteButtons();
  observeStop(false);
  document.body.replaceChildren();
  call.mockReset();
  track.stop.mockClear();
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.stubGlobal("OfflineAudioContext", FakeOffline);
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: async () => ({ getTracks: () => [track] }) }, configurable: true });
  call.mockImplementation(async (cmd: string) => (cmd === "library_add" ? { id: "01NOTE" } : "ship it"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the voice note control", () => {
  it("shows a recording's clock, Stop and Cancel in every box on screen, and Stop there keeps it for its own box", async () => {
    const insert = vi.fn();
    const chat = voiceNoteButton(() => box("chat:P1", site, insert), true);
    const card = voiceNoteButton(() => box("card:P2:yoke-1", other));
    document.body.append(chat, card);
    named(chat, "Record a voice note")!.click();
    await settle();
    expect(voiceNote()?.phase.kind).toBe("recording");
    // The person moved to another project's card: its box can end the recording.
    chat.remove();
    await vi.advanceTimersByTimeAsync(3000);
    expect(card.querySelector('[role="timer"]')?.textContent).toBe("0:03 / 30:00");
    expect(card.querySelector(".voice-note-where")?.textContent).toBe("for another chat");
    expect(named(card, "Cancel the voice note recording for another box")).toBeTruthy();
    named(card, "Stop")!.click();
    await settle();
    expect(track.stop).toHaveBeenCalled();
    expect(call.mock.calls.find((c) => c[0] === "library_add")?.[1]).toMatchObject({ id: "P1" });
    expect(insert).toHaveBeenCalledWith("lib-01NOTE ship it");
    expect(voiceOutcome("chat:P1")).toBeNull();
  });

  it("names whose box a recording elsewhere is for: this project's chat, another chat, or another card", async () => {
    const chat = voiceNoteButton(() => box("chat:P1", site, vi.fn()), true);
    const sameCard = voiceNoteButton(() => box("card:P1:yoke-1", site));
    const otherChat = voiceNoteButton(() => box("chat:P2", other));
    document.body.append(chat, sameCard, otherChat);
    named(chat, "Record a voice note")!.click();
    await settle();
    expect(sameCard.querySelector(".voice-note-where")?.textContent).toBe("for the chat");
    expect(otherChat.querySelector(".voice-note-where")?.textContent).toBe("for another chat");
    expect(chat.querySelector(".voice-note-where")).toBeNull();
    cancelVoiceNote();
    const card = voiceNoteButton(() => box("card:P1:yoke-2", site, vi.fn()));
    document.body.append(card);
    named(card, "Record a voice note")!.click();
    await settle();
    expect(sameCard.querySelector(".voice-note-where")?.textContent).toBe("for another card");
    cancelVoiceNote();
    const thread = voiceNoteButton(() => box("chat:P1\0m1", site));
    const nextThread = voiceNoteButton(() => box("chat:P1\0m2", site));
    document.body.append(thread, nextThread);
    named(thread, "Record a voice note")!.click();
    await settle();
    expect(chat.querySelector(".voice-note-where")?.textContent).toBe("for a thread");
    expect(nextThread.querySelector(".voice-note-where")?.textContent).toBe("for another thread");
    expect(otherChat.querySelector(".voice-note-where")?.textContent).toBe("for another chat");
    cancelVoiceNote();
  });

  it("stops and keeps a recording once no box is on screen, and its box says why", async () => {
    const insert = vi.fn();
    const card = voiceNoteButton(() => box("card:P1:yoke-1", site, insert));
    document.body.append(card);
    named(card, "Record a voice note")!.click();
    await settle();
    // The card's drawer closed: nothing on screen can stop it.
    card.remove();
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(voiceNote()).toBeNull();
    expect(track.stop).toHaveBeenCalled();
    expect(insert).toHaveBeenCalledWith("lib-01NOTE ship it");
    expect(voiceOutcome("card:P1:yoke-1")).toBe("Recording stopped when its message box closed. The note was kept.");
  });

  it("stops and keeps a recording once its card is hidden behind a canvas", async () => {
    const insert = vi.fn();
    const card = voiceNoteButton(() => box("card:P1:yoke-1", site, insert));
    const drawer = document.createElement("div");
    drawer.append(card);
    document.body.append(drawer);
    named(card, "Record a voice note")!.click();
    await settle();
    drawer.hidden = true;
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(voiceNote()).toBeNull();
    expect(track.stop).toHaveBeenCalled();
    expect(insert).toHaveBeenCalledWith("lib-01NOTE ship it");
  });

  it("keeps the same Stop button, and the focus on it, while the clock runs", async () => {
    const chat = voiceNoteButton(() => box("chat:P1", site), true);
    document.body.append(chat);
    named(chat, "Record a voice note")!.click();
    await settle();
    const stop = named(chat, "Stop")!;
    stop.focus();
    await vi.advanceTimersByTimeAsync(3000);
    expect(chat.querySelector('[role="timer"]')?.textContent).toBe("0:03 / 30:00");
    expect(named(chat, "Stop")).toBe(stop);
    expect(document.activeElement).toBe(stop);
    cancelVoiceNote();
    await settle();
    // The next note's row starts its own clock.
    named(chat, "Record a voice note")!.click();
    await settle();
    expect(chat.querySelector('[role="timer"]')?.textContent).toBe("0:00 / 30:00");
    cancelVoiceNote();
  });

  it("keeps drawing the chat's box after it was off the page", async () => {
    const chat = voiceNoteButton(() => box("chat:P1", site), true);
    const card = voiceNoteButton(() => box("card:P1:yoke-1", site));
    document.body.append(card);
    // A note recorded and cancelled from the card while the chat's box was off the page.
    named(card, "Record a voice note")!.click();
    await settle();
    named(card, "Cancel the voice note")!.click();
    await settle();
    card.remove();
    document.body.append(chat);
    named(chat, "Record a voice note")!.click();
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    expect(chat.querySelector('[role="timer"]')?.textContent).toBe("0:02 / 30:00");
  });

  it("offers no mic to someone who can't add to the Library, but still shows another box's recording", async () => {
    const viewer = voiceNoteButton(() => box("chat:P2", other, vi.fn(), false));
    document.body.append(viewer);
    expect(named(viewer, "Record a voice note")).toBeUndefined();
    const card = voiceNoteButton(() => box("card:P1:yoke-1", site));
    document.body.append(card);
    named(card, "Record a voice note")!.click();
    await settle();
    expect(named(viewer, "Stop")).toBeTruthy();
  });
});
