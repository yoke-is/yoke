// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChat, type ChatState } from "./chat";
import { invoke } from "@tauri-apps/api/core";
import { clipFacts, clipName, phoneClips, withClip, type Clip } from "./clip";
import type { CommandState } from "./stopLogic";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));

const CLIP: Clip = { file: "a.mp4", size: 5_347_738, seconds: 42.4, poster: "data:image/jpeg;base64,AA==" };
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const base = (over: Partial<ChatState> = {}): ChatState => ({ project: { id: "p1", name: "yoke" }, events: [], link: { kind: "connected", mac: "imac" }, stop: { button: [], bar: null }, ...over });

function mount() {
  /** The picker, held open until the test answers it. */
  const picks: { take(c: Clip | null): void; fail(e: unknown): void }[] = [];
  const deps = {
    send: vi.fn(async (_p: string, _t: string, _c?: Clip) => "c1"),
    withdraw: vi.fn(async () => true),
    read: vi.fn(async (): Promise<CommandState | null> => ({ state: "queued" })),
    back: vi.fn(),
    voice: { start: vi.fn(async () => {}), stop: vi.fn(async () => ({ text: "Use this scene", interrupted: false })), cancel: vi.fn(async () => {}), speak: vi.fn(async () => {}), hush: vi.fn(async () => {}) },
    clips: { pick: vi.fn(() => new Promise<Clip | null>((take, fail) => picks.push({ take, fail }))), drop: vi.fn(), forget: vi.fn() },
    recorder: { note: vi.fn(async () => {}), keep: vi.fn(async () => ({ file: "n.m4a", size: 1, seconds: 1, sound: true, text: "", interrupted: false })), discard: vi.fn(async () => {}) },
  };
  const chat = createChat(deps);
  document.body.replaceChildren(chat.el);
  chat.update(base());
  const box = chat.el.querySelector("textarea")!;
  const find = (label: string) => [...chat.el.querySelectorAll("button")].find((b) => b.textContent === label)!;
  const type = (text: string) => { box.value = text; box.dispatchEvent(new Event("input")); };
  const add = async (c: Clip | null = CLIP) => { find("Video").click(); picks[picks.length - 1].take(c); await flush(); };
  return { chat, deps, picks, find, type, add, tap: (l: string) => find(l).click(), row: () => chat.el.querySelector(".chat-clip")!.textContent, lines: () => [...chat.el.querySelectorAll(".line")].map((l) => l.textContent) };
}
beforeEach(() => { HTMLElement.prototype.setPointerCapture = vi.fn(); });
afterEach(() => document.body.replaceChildren());

describe("the phone's own picker", () => {
  it("answers nothing when it was closed, and says why when it failed", async () => {
    const answers = (e: unknown) => vi.mocked(invoke).mockRejectedValueOnce(e);
    answers({ code: "cancelled", message: "nothing was picked" });
    expect(await phoneClips.pick()).toBeNull();
    answers({ code: "camera", message: "Yoke can't use the camera." });
    await expect(phoneClips.pick()).rejects.toBe("Yoke can't use the camera.");
    answers({ code: "failed", message: "That video couldn't be read." });
    await expect(phoneClips.pick()).rejects.toBe("That video couldn't be read.");
  });
});

describe("a video from the phone", () => {
  it("shows its length and size, goes with the words, counts up, and gives way to the Mac's copy", async () => {
    const { chat, deps, type, add, tap, row, lines, find } = mount();
    await add();
    expect(row()).toContain("Video · 0:42 · 5.1 MB");
    expect(find("Video").disabled).toBe(true);
    type("Use this scene");
    tap("Send");
    const text = "Use this scene\n\nVideo from iPhone · 0:42 · 5.1 MB";
    expect(deps.send).toHaveBeenCalledWith("p1", text, CLIP);
    expect(row()).toBe("");
    await flush();
    expect(lines()[0]).toContain("Waiting to reach imac");
    chat.command("c1", { state: "uploading", have: 2_400_000, size: CLIP.size });
    expect(lines()[0]).toContain("Sending the video, 44%. Keep Yoke openDon't send");
    chat.update(base({ link: { kind: "offline", mac: "imac" } }));
    expect(lines()[0]).toContain("Waiting to reach imac. It has 44% of the videoDon't send");
    chat.update(base());
    expect(lines()[0]).toContain("Sending the video, 44%");
    chat.command("c1", { state: "uploading", have: 4_800_000, size: CLIP.size });
    expect(lines()[0]).toContain("89%");
    chat.command("c1", { state: "sent" });
    chat.command("c1", { state: "uploading", have: 1, size: CLIP.size });
    expect(lines()[0]).toContain("hasn't picked it up yet");
    expect(deps.clips.drop).not.toHaveBeenCalled();
    chat.command("c1", { state: "acked", ack: { status: "done" } });
    expect(deps.clips.drop).toHaveBeenCalledTimes(1);
    chat.update(base({ events: [{ type: "sent", id: "m1", at: 1, text, to: "p1", label: "yoke" }] }));
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain("0:42 · 5.1 MB");
  });

  it("can go with no words, or with the words said into Push to Talk", async () => {
    // Faked first: the chat takes the clock when it is made.
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const { deps, add, tap, find } = mount();
    await add();
    tap("Send");
    expect(deps.send).toHaveBeenLastCalledWith("p1", "Video from iPhone · 0:42 · 5.1 MB", CLIP);
    await add();
    const hold = find("Push to Talk");
    hold.dispatchEvent(new PointerEvent("pointerdown", { button: 0 }));
    await flush();
    // Longer than a tap.
    now.mockReturnValue(2_000);
    hold.dispatchEvent(new PointerEvent("pointerup"));
    now.mockRestore();
    await flush();
    expect(deps.send).toHaveBeenLastCalledWith("p1", "Use this scene\n\nVideo from iPhone · 0:42 · 5.1 MB", CLIP);
  });

  it("holds Send while it is made ready, in its own project only", async () => {
    const { chat, picks, type, tap, find, row } = mount();
    tap("Video");
    type("typed meanwhile");
    expect(row()).toBe("Getting the video ready…");
    expect([find("Send").disabled, find("Push to Talk").disabled, find("Video").disabled]).toEqual([true, true, true]);
    chat.update(base({ project: { id: "p2", name: "site" } }));
    type("other");
    expect([row(), find("Send").disabled]).toEqual(["", false]);
    picks[0].take(CLIP);
    await flush();
    expect(row()).toBe("");
    chat.update(base());
    expect(row()).toContain("0:42");
    expect(find("Send").disabled).toBe(false);
  });

  it("says why one couldn't be added, and nothing when none was chosen", async () => {
    const { picks, add, tap, row, find } = mount();
    await add(null);
    expect(row()).toBe("");
    tap("Video");
    picks[1].fail("That video is longer than two minutes. Pick a shorter one, or trim it first.");
    await flush();
    expect(row()).toBe("That video is longer than two minutes. Pick a shorter one, or trim it first.");
    expect(find("Video").disabled).toBe(false);
    tap("Video");
    expect(row()).toBe("Getting the video ready…");
  });

  it("keeps the video of a message that failed for Try again, and drops one removed or taken back", async () => {
    const { chat, deps, add, tap, lines } = mount();
    await add();
    tap("Remove");
    expect(deps.clips.drop).toHaveBeenCalledTimes(1);
    await add();
    tap("Send");
    await flush();
    chat.command("c1", { state: "acked", ack: { status: "refused", error: "No room." } });
    expect(lines()[0]).toContain("Not sent. No room.");
    tap("Try again");
    await flush();
    expect(deps.send).toHaveBeenLastCalledWith("p1", "Video from iPhone · 0:42 · 5.1 MB", CLIP);
    expect(lines()).toHaveLength(1);
    expect(deps.clips.drop).toHaveBeenCalledTimes(1);
    chat.command("c1", { state: "uploading", have: 1, size: 100 });
    tap("Don't send");
    await flush();
    expect(lines()).toEqual([]);
    expect(deps.clips.drop).toHaveBeenCalledTimes(2);
  });

  it("drops every video when the phone leaves its Mac, one still being made ready too", async () => {
    const { chat, deps, picks, add, tap, row } = mount();
    await add();
    tap("Send");
    await flush();
    await add();
    chat.update(base({ project: { id: "p2", name: "site" } }));
    tap("Video");
    chat.forget();
    expect(deps.clips.forget).toHaveBeenCalledTimes(1);
    expect(deps.clips.drop).not.toHaveBeenCalled();
    picks[2].take(CLIP);
    await flush();
    expect(deps.clips.drop).toHaveBeenCalledTimes(1);
    expect(row()).toBe("");
    chat.update(base());
    expect([row(), chat.el.querySelectorAll(".line").length]).toEqual(["", 0]);
  });

  it("drops every video when the account changes, but no message without one", async () => {
    const { chat, deps, picks, type, add, tap, row, lines } = mount();
    type("just words");
    tap("Send");
    await flush();
    deps.send.mockResolvedValueOnce("c2");
    await add();
    tap("Send");
    await flush();
    chat.command("c2", { state: "uploading", have: 1, size: 100 });
    deps.send.mockRejectedValueOnce("No room.");
    await add();
    tap("Send");
    await flush();
    await add();
    chat.update(base({ project: { id: "p2", name: "site" } }));
    tap("Video");
    chat.forgetVideos();
    expect(deps.clips.forget).toHaveBeenCalledTimes(1);
    expect(deps.withdraw.mock.calls).toEqual([["c2"]]);
    picks[3].take(CLIP);
    await flush();
    expect(deps.clips.drop).toHaveBeenCalledTimes(1);
    expect(row()).toBe("");
    chat.update(base());
    expect(row()).toBe("");
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain("just words");
  });

  it("says nothing of one that couldn't be made ready after the account changed", async () => {
    const { chat, picks, tap, row, find } = mount();
    tap("Video");
    chat.forgetVideos();
    picks[0].fail("That video couldn't be read.");
    await flush();
    expect(row()).toBe("");
    expect(find("Video").disabled).toBe(false);
  });

  it("takes one back that was only just being handed over when the account changed", async () => {
    const { chat, deps, add, tap, lines } = mount();
    let handed = (_id: string) => {};
    deps.send.mockReturnValueOnce(new Promise((r) => { handed = r; }));
    await add();
    tap("Send");
    chat.forgetVideos();
    expect(lines()).toEqual([]);
    expect(deps.withdraw).not.toHaveBeenCalled();
    handed("c9");
    await flush();
    expect(deps.withdraw.mock.calls).toEqual([["c9"]]);
  });

  it("keeps the line of one that has already left the phone when the account changes", async () => {
    const { chat, deps, add, tap, lines } = mount();
    await add();
    tap("Send");
    await flush();
    chat.command("c1", { state: "sent" });
    chat.forgetVideos();
    expect(deps.withdraw).not.toHaveBeenCalled();
    expect(lines()[0]).toContain("hasn't picked it up yet");
  });

  it("names it by length, size and when", () => {
    expect(clipFacts({ file: "a", size: 11_848_909, seconds: 119.7 })).toBe("2:00 · 11.3 MB");
    expect(withClip("", CLIP)).toBe("Video from iPhone · 0:42 · 5.1 MB");
    expect(clipName(new Date(2026, 0, 5, 9, 3), CLIP)).toBe("Video from iPhone 2026-01-05 at 09.03.mp4");
  });
});
