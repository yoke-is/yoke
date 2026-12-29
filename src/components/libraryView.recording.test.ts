// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = {
  state: { role: "host", view: "library", selected: "p1" },
  call: vi.fn(async (cmd: string) => (cmd === "library_list" ? [] : null)),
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

describe("a save that ends while the microphone is on", () => {
  /** Holds library_add until the returned function is called. */
  const holdAdd = () => {
    const base = app.call.getMockImplementation()!;
    let end = () => {};
    app.call.mockImplementation(async (cmd: string) => {
      if (cmd !== "library_add") return base(cmd);
      await new Promise<void>((r) => (end = r));
      app.call.mockImplementation(base);
      return { id: "n1", kind: "text", title: "Saved", added_at: 0 } as never;
    });
    return () => end();
  };
  const settle = async () => { for (let i = 0; i < 5; i++) await flush(); };

  it.each([
    ["pasted text", "Paste content", ".lib-paste", "words", "Add to Library"],
    ["link", "Add a URL", ".lib-panel input", "https://example.com", "Add link"],
  ])("leaves Stop recording on screen after a %s is saved", async (_, open, box, words, save) => {
    const end = holdAdd();
    press(open);
    show().querySelector<HTMLInputElement>(box)!.value = words;
    press(save);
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

  it("reads another project's Library once while the microphone is still being asked for, and doesn't use a late yes", async () => {
    const other = { id: "p2", name: "Other", folder: "/", kitchen: { host: "local", name: "p2" } } as never;
    pressStart();
    app.call.mockClear();
    for (let i = 0; i < 3; i++) {
      libraryView(other);
      await flush();
    }
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "library_list")).toHaveLength(1);
    grant!();
    await flush();
    expect(recorders).toHaveLength(0);
    expect(tracks[0].stopped).toBe(true);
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

describe("the microphone prompt", () => {
  it("doesn't promise audio stays on this Mac, since a shared Library keeps recordings on the host's", () => {
    const plist = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../src-tauri/Info.plist"), "utf8");
    const prompt = plist.match(/<key>NSMicrophoneUsageDescription<\/key>\s*<string>([^<]*)<\/string>/)?.[1] ?? "";
    expect(prompt).not.toMatch(/never leaves/i);
    expect(prompt).toMatch(/Library/);
  });
});
