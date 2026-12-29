// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChat, type ChatState } from "./chat";
import { clipName, type Clip } from "./clip";
import { NOTE_MAX_MS, type Kept } from "./note";
import type { CommandState } from "./stopLogic";
import type { Heard } from "./talk";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));

const NOTE: Kept = { file: "n.m4a", size: 1_153_434, seconds: 187.2, sound: true, text: "The north gate sticks.", interrupted: false };
const { text: _t, interrupted: _i, ...SOUND } = NOTE;
const base = (over: Partial<ChatState> = {}): ChatState => ({ project: { id: "p1", name: "yoke" }, events: [], link: { kind: "connected", mac: "imac" }, stop: { button: [], bar: null }, ...over });
const flush = () => vi.advanceTimersByTimeAsync(0);

function mount() {
  let on: (h: Heard) => void = () => {};
  const recorder = { note: vi.fn(async (f: (h: Heard) => void) => { on = f; }), keep: vi.fn(async (): Promise<Kept> => ({ ...NOTE })), discard: vi.fn(async () => {}) };
  const deps = {
    send: vi.fn(async (_p: string, _t: string, _c?: Clip) => "c1"),
    withdraw: vi.fn(async () => true),
    read: vi.fn(async (): Promise<CommandState | null> => ({ state: "queued" })),
    back: vi.fn(),
    voice: { start: vi.fn(async (_on: (h: Heard) => void) => {}), stop: vi.fn(async () => ({ text: "", interrupted: false })), cancel: vi.fn(async () => {}), speak: vi.fn(async () => {}), hush: vi.fn(async () => {}) },
    clips: { pick: vi.fn(async () => null), drop: vi.fn(), forget: vi.fn() },
    recorder,
  };
  const chat = createChat(deps);
  document.body.replaceChildren(chat.el);
  chat.update(base());
  const box = chat.el.querySelector("textarea")!;
  const find = (label: string) => [...chat.el.querySelectorAll("button")].find((b) => b.textContent === label)!;
  const tap = async (label: string) => { find(label).click(); await flush(); };
  return {
    chat, deps, recorder, box, find, tap,
    hears: (h: Heard) => on(h),
    recording: () => chat.el.querySelector(".chat-composer")!.classList.contains("noting"),
    note: () => chat.el.querySelector(".chat-note")!,
    row: () => chat.el.querySelector(".chat-clip")!.textContent,
    lines: () => [...chat.el.querySelectorAll(".line")].map((l) => l.textContent),
  };
}
beforeEach(() => { vi.useFakeTimers(); HTMLElement.prototype.setPointerCapture = vi.fn(); });
afterEach(() => { vi.useRealTimers(); document.body.replaceChildren(); });

describe("a voice note from the phone", () => {
  it("records with one tap and sends with the next: its words, and its sound as the file", async () => {
    const { chat, deps, hears, tap, recording, note, lines, find } = mount();
    await tap("Record");
    expect(recording()).toBe(true);
    expect(document.activeElement).toBe(find("Stop and send"));
    hears({ kind: "words", text: "The north" });
    await vi.advanceTimersByTimeAsync(65_000);
    expect(note().textContent).toContain("1:05The north");
    await tap("Stop and send");
    expect(recording()).toBe(false);
    expect(deps.send).toHaveBeenCalledExactlyOnceWith("p1", "The north gate sticks.\n\nVoice note from iPhone · 3:07 · 1.1 MB", SOUND);
    chat.command("c1", { state: "uploading", have: 1, size: 2 });
    expect(lines()[0]).toContain("Sending the voice note, 50%. Keep Yoke open");
    chat.command("c1", { state: "acked", ack: { status: "done" } });
    expect(deps.clips.drop).toHaveBeenCalledExactlyOnceWith(SOUND);
  });

  it("goes after what was typed, and says so when the phone made no words", async () => {
    const { deps, recorder, box, tap } = mount();
    box.value = "@eng1";
    box.dispatchEvent(new Event("input"));
    recorder.keep.mockResolvedValue({ ...NOTE, text: " " });
    await tap("Record");
    await tap("Stop and send");
    expect(deps.send.mock.calls[0][1]).toMatch(/^@eng1\s\(This iPhone made no words of it: the recording has them\.\)\n\nVoice note from iPhone/);
    expect(box.value).toBe("");
  });

  it("stopped without sending, it waits with its words until it is sent or removed", async () => {
    const { deps, box, tap, row } = mount();
    await tap("Record");
    await tap("Stop, don't send yet");
    expect(deps.send).not.toHaveBeenCalled();
    expect(row()).toContain("Voice note · 3:07 · 1.1 MBNot sent yet. Send it, or remove it.");
    expect(box.value).toBe("The north gate sticks.");
    await tap("Send");
    expect(deps.send).toHaveBeenCalledExactlyOnceWith("p1", "The north gate sticks.\n\nVoice note from iPhone · 3:07 · 1.1 MB", SOUND);
  });

  it("isn't split from its words by what is said while it waits", async () => {
    const { deps, box, tap, row, find } = mount();
    deps.voice.stop.mockResolvedValue({ text: "Something else", interrupted: false });
    await tap("Record");
    await tap("Stop, don't send yet");
    const hold = find("Push to Talk");
    hold.dispatchEvent(new PointerEvent("pointerdown", { button: 0 }));
    await vi.advanceTimersByTimeAsync(2_000);
    hold.dispatchEvent(new PointerEvent("pointerup"));
    await flush();
    expect(deps.send).toHaveBeenCalledExactlyOnceWith("p1", "Something else");
    expect(row()).toContain("Voice note · 3:07");
    expect(box.value).toBe("The north gate sticks.");
  });

  it("leaves the keyboard's place alone while it records", async () => {
    const { chat, tap } = mount();
    await tap("Record");
    const back = chat.el.querySelector<HTMLElement>(".chat-back")!;
    back.focus();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(document.activeElement).toBe(back);
  });

  it("starting, it doesn't take the keyboard from the button that holds the note back", async () => {
    const { recorder, tap, find } = mount();
    let started = () => {};
    recorder.note.mockReturnValueOnce(new Promise<void>((done) => { started = done; }));
    await tap("Record");
    const hold = find("Stop, don't send yet");
    hold.focus();
    started();
    await flush();
    expect(find("Stop and send").disabled).toBe(false);
    expect(document.activeElement).toBe(hold);
  });

  it("says when the phone had no room for more", async () => {
    const { recorder, hears, tap, row } = mount();
    recorder.keep.mockResolvedValue({ ...NOTE, interrupted: true, full: true });
    await tap("Record");
    hears({ kind: "ended", interrupted: true });
    await flush();
    expect(row()).toContain("The phone has no room for more, so recording stopped there.");
  });

  it("cut off by a call, it is kept and not sent", async () => {
    const { deps, hears, tap, row, recording } = mount();
    await tap("Record");
    hears({ kind: "ended", interrupted: true });
    await flush();
    expect(recording()).toBe(false);
    expect(deps.send).not.toHaveBeenCalled();
    expect(row()).toContain("Something else took the sound, so recording stopped there. Send it, or remove it.");
  });

  it("cut off just before Stop is tapped, it isn't sent with its end missing", async () => {
    const { deps, recorder, tap, row } = mount();
    recorder.keep.mockResolvedValue({ ...NOTE, interrupted: true });
    await tap("Record");
    await tap("Stop and send");
    expect(deps.send).not.toHaveBeenCalled();
    expect(row()).toContain("recording stopped there");
  });

  it("stays with its own project when the chat closes or another opens", async () => {
    const { chat, deps, tap, row } = mount();
    await tap("Record");
    chat.update(base({ project: { id: "p2", name: "site" } }));
    await flush();
    expect(row()).toBe("");
    chat.update(base());
    expect(row()).toContain("Recording stopped when you left the chat.");
    await tap("Remove");
    expect(deps.clips.drop).toHaveBeenCalledExactlyOnceWith(SOUND);
    await tap("Record");
    chat.left();
    await flush();
    expect(deps.send).not.toHaveBeenCalled();
    expect(row()).toContain("Voice note · 3:07");
  });

  it("ends at 30 minutes, kept", async () => {
    const { deps, recorder, tap, row } = mount();
    await tap("Record");
    await vi.advanceTimersByTimeAsync(NOTE_MAX_MS - 1_000);
    expect(recorder.keep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(recorder.keep).toHaveBeenCalledTimes(1);
    expect(deps.send).not.toHaveBeenCalled();
    expect(row()).toContain("That's 30 minutes");
  });

  it("says why it can't record, and is ready to try again", async () => {
    const { recorder, tap, row, recording, find } = mount();
    recorder.note.mockRejectedValueOnce({ code: "mic_denied" });
    await tap("Record");
    expect(row()).toBe("Yoke can't use the microphone. Allow it in the iPhone's Settings, under Yoke.");
    expect(recording()).toBe(false);
    expect(find("Record").disabled).toBe(false);
    await tap("Record");
    expect(row()).toBe("");
    recorder.keep.mockRejectedValueOnce({ code: "empty" });
    await tap("Stop and send");
    expect(row()).toBe("Nothing was recorded. Try again.");
  });

  it("given up while iOS still asks for the microphone, it never starts", async () => {
    const { recorder, tap, recording } = mount();
    let allow = () => {};
    recorder.note.mockReturnValueOnce(new Promise<void>((done) => { allow = done; }));
    await tap("Record");
    await tap("Stop, don't send yet");
    expect(recorder.discard).toHaveBeenCalledTimes(1);
    allow();
    await flush();
    expect(recording()).toBe(false);
    expect(recorder.keep).not.toHaveBeenCalled();
  });

  it.each(["forget", "forgetVideos"] as const)("goes with %s: the phone left its Mac, or someone else signed in; also while it is being made ready", async (end) => {
    const { chat, deps, recorder, tap, row } = mount();
    await tap("Record");
    chat[end]();
    await flush();
    expect(recorder.discard).toHaveBeenCalledTimes(1);
    let ready = (_: Kept) => {};
    recorder.keep.mockReturnValueOnce(new Promise((done) => { ready = done; }));
    await tap("Record");
    await tap("Stop and send");
    chat[end]();
    ready({ ...NOTE });
    await flush();
    expect(deps.clips.drop).toHaveBeenCalledTimes(1);
    expect(deps.send).not.toHaveBeenCalled();
    expect(row()).toBe("");
  });

  it.each(["forget", "forgetVideos"] as const)("kept back, its words go with it on %s, in every project, and so does what was still being said", async (end) => {
    const { chat, deps, box, find, tap, row } = mount();
    const p2 = base({ project: { id: "p2", name: "site" } });
    await tap("Record");
    await tap("Stop, don't send yet");
    expect(box.value).toBe("The north gate sticks.");
    chat.update(p2);
    deps.voice.start.mockImplementationOnce(async (on) => on({ kind: "words", text: "Half a thought" }));
    find("Push to Talk").dispatchEvent(new PointerEvent("pointerdown", { button: 0 }));
    await flush();
    chat[end]();
    chat.left();
    expect(box.value).toBe("");
    chat.update(base());
    expect([box.value, row(), find("Send").disabled]).toEqual(["", "", true]);
    // The next words stand alone.
    await tap("Record");
    await tap("Stop and send");
    expect(deps.send).toHaveBeenCalledExactlyOnceWith("p1", "The north gate sticks.\n\nVoice note from iPhone · 3:07 · 1.1 MB", SOUND);
  });

  it("is offered only when nothing else has the microphone or its place", async () => {
    const { chat, tap, find } = mount();
    await tap("Speak");
    expect(find("Record").disabled).toBe(true);
    await tap("Speak");
    expect(find("Record").disabled).toBe(false);
    chat.update(base({ link: { kind: "unpaired" } as ChatState["link"] }));
    expect(find("Record").disabled).toBe(true);
  });

  it("is named by when it was made", () => {
    expect(clipName(new Date(2026, 0, 5, 9, 3), SOUND)).toBe("Voice note from iPhone 2026-01-05 at 09.03.m4a");
  });
});
