// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const note = { id: "m1", kind: "text", title: "Moment", mime: "text/plain", size: 1, excerpt: "", file: "m1.txt", added_by: "AD", added_at: 1 };
const app = {
  state: { role: "host", view: "library", selected: "p1" },
  call: vi.fn(async (cmd: string) => (cmd === "library_list" ? [note] : null)),
  render: vi.fn(),
};
vi.mock("../app", () => app);

/** A microphone track and a MediaRecorder that only remember what was done to them. */
class Track { stopped = false; stop() { this.stopped = true; } }
const tracks: Track[] = [];
const recorders: FakeRecorder[] = [];
class FakeRecorder extends EventTarget {
  state = "inactive";
  mimeType = "audio/webm";
  constructor() { super(); recorders.push(this); }
  start() { this.state = "recording"; }
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    // As in WebKit, the last data and the stop event come after stop() returns.
    setTimeout(() => {
      this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob(["x"]) }));
      this.dispatchEvent(new Event("stop"));
    }, 0);
  }
}
let grant: (() => void) | null = null;
const getUserMedia = vi.fn(() => new Promise((resolve) => {
  const t = new Track();
  tracks.push(t);
  grant = () => resolve({ getTracks: () => [t] });
}));
vi.stubGlobal("MediaRecorder", FakeRecorder);
Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });

const { libraryView, leaveLibrary } = await import("./libraryView");
const { observeStop, stopped } = await import("../stopSignal");
const project = { id: "p1", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p1" } } as never;
const flush = () => new Promise((r) => setTimeout(r, 0));
const show = () => {
  document.body.replaceChildren(libraryView(project));
  return document.body;
};
const press = (text: string) => {
  const b = [...show().querySelectorAll<HTMLElement>("button")].find((x) => x.textContent?.trim() === text || x.getAttribute("aria-label") === text);
  if (!b) throw new Error(`no ${text} button`);
  b.click();
};
/** Opens the Record panel, if it isn't open, and presses Start recording. */
function pressStart() {
  if (!show().textContent?.includes("Start recording")) press("Record audio");
  press("Start recording");
}
async function startRecording() {
  pressStart();
  await flush();
  grant!();
  await flush();
}

beforeEach(async () => {
  observeStop(false);
  tracks.length = 0;
  recorders.length = 0;
  grant = null;
  getUserMedia.mockClear();
  show();
  await flush();
});
afterEach(async () => {
  leaveLibrary();
  await flush();
});

describe("Library recording and Stop", () => {
  it("ends a recording when everything stops, and turns the microphone off", async () => {
    await startRecording();
    expect(recorders[0].state).toBe("recording");
    stopped();
    await flush();
    expect(recorders[0].state).toBe("inactive");
    expect(tracks.every((t) => t.stopped)).toBe(true);
    const view = show().textContent;
    expect(view).not.toContain("Stop recording");
    // What was recorded before Stop is kept for Save or Discard.
    expect(view).toContain("Save to Library");
    expect([...show().querySelectorAll("button")].find((b) => b.textContent === "Discard")!.classList.contains("danger")).toBe(true);
  });

  it("doesn't start one when the microphone is granted after Stop", async () => {
    pressStart();
    await flush();
    stopped();
    grant!();
    await flush();
    expect(recorders).toHaveLength(0);
    expect(tracks.every((t) => t.stopped)).toBe(true);
    const view = show().textContent;
    expect(view).not.toContain("Waiting for the microphone");
    expect(view).toContain("Start recording");
    expect(view).toContain("Stopped. Resume before recording.");
  });

  it("doesn't ask for the microphone while stopped, and says why", async () => {
    observeStop(true);
    pressStart();
    await flush();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(show().querySelector<HTMLButtonElement>(".lib-panel button.primary")!.disabled).toBe(true);
    expect(show().textContent).toContain("Stopped. Resume before recording.");
    // The note is about now: Resume takes it away.
    observeStop(false);
    expect(show().textContent).not.toContain("Stopped.");
  });
});

describe("a follow-up while the microphone is on", () => {
  it("can't be opened over Stop recording, from asking for the microphone until it is off", async () => {
    const off = () => show().querySelector<HTMLButtonElement>('[aria-label="Write a follow-up to Moment"]')!.disabled;
    expect(off()).toBe(false);
    pressStart();
    await flush();
    expect(off()).toBe(true);
    grant!();
    await flush();
    expect(off()).toBe(true);
    press("Stop recording");
    await flush();
    await flush();
    expect(off()).toBe(false);
  });
});

describe("a save that ends while the microphone is on", () => {
  /** Holds library_add until the returned function is called. */
  const holdAdd = () => {
    const base = app.call.getMockImplementation()!;
    let end = () => {};
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd !== "library_add") return base(cmd);
      await new Promise<void>((r) => (end = r));
      app.call.mockImplementation(base);
      return { ...note, id: "n1" } as never;
    });
    return () => end();
  };
  const settle = async () => { for (let i = 0; i < 5; i++) await flush(); };

  it("leaves Stop recording on screen after a pasted text is saved", async () => {
    const end = holdAdd();
    press("Paste content");
    show().querySelector<HTMLTextAreaElement>(".lib-paste")!.value = "words";
    press("Add to Library");
    await startRecording();
    end();
    await settle();
    expect(show().textContent).toContain("Stop recording");
  });

  it("leaves it there after an earlier recording, discarded meanwhile, is saved", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));
    await startRecording();
    press("Stop recording");
    await settle();
    const end = holdAdd();
    press("Save to Library");
    await settle();
    press("Discard");
    await startRecording();
    end();
    await settle();
    expect(show().textContent).toContain("Stop recording");
  });
});

describe("the microphone prompt", () => {
  it("doesn't promise audio stays on this Mac, since a shared Library keeps recordings on the host's", () => {
    const plist = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../src-tauri/Info.plist"), "utf8");
    const prompt = plist.match(/<key>NSMicrophoneUsageDescription<\/key>\s*<string>([^<]*)<\/string>/)?.[1] ?? "";
    expect(prompt).not.toMatch(/never leaves/i);
    expect(prompt).toMatch(/Library/);
  });
});
