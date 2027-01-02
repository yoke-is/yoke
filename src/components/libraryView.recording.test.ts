// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = {
  state: { role: "host", view: "library", selected: "p1", projects: [{ id: "p1" }] },
  call: vi.fn(async (cmd: string) => (cmd === "library_list" ? [] : cmd === "library_memory_available" ? true : null)),
  render: vi.fn(),
};
vi.mock("../app", () => app);
let who: string | null = null;
vi.mock("../signin", () => ({ signedInPerson: () => who && { user_id: who } }));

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

const { libraryView, leaveLibrary, forgetLibrary, libraryBlocksRestart } = await import("./libraryView");
const { keepingFocus } = await import("../dom");
const { observeStop, stopped } = await import("../stopSignal");
const project = { id: "p1", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p1" } } as never;
const flush = () => new Promise((r) => setTimeout(r, 0));
const show = (p = project) => {
  document.body.replaceChildren(libraryView(p));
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
  forgetLibrary("p1");
  who = null;
});

describe("leaving with a recording", () => {
  const other = { id: "p2", name: "Other", folder: "/", kitchen: { host: "local", name: "p2" } } as never;

  it.each([
    ["another view", () => leaveLibrary()],
    ["another project", () => void libraryView(other)],
  ])("for %s turns the microphone off, and it waits in its own project only", async (_, leave) => {
    app.call.mockClear();
    await startRecording();
    expect(libraryBlocksRestart()).toBe(true);
    leave();
    await flush();
    expect(tracks[0].stopped).toBe(true);
    expect(document.querySelector(".toast")?.textContent).toBe("Recording stopped. It's in Yoke's Library, to save or discard.");
    expect(show(other).textContent).not.toContain("Save to Library");
    // Coming and going again doesn't drop a stopped one, and an update doesn't restart Yoke over it.
    leaveLibrary();
    expect(libraryBlocksRestart()).toBe(true);
    app.state.projects = [];
    expect(libraryBlocksRestart()).toBe(false);
    app.state.projects = [{ id: "p1" }];
    expect(show().textContent).toContain("Save to Library");
    expect(app.call).not.toHaveBeenCalledWith("library_add", expect.anything());
    press("Discard");
    expect(libraryBlocksRestart()).toBe(false);
  });

  it("reads the other project's Library once, however often it is drawn while the recording ends", async () => {
    show(other);
    await flush();
    await startRecording();
    app.call.mockClear();
    for (let i = 0; i < 3; i++) libraryView(other);
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "library_list")).toHaveLength(1);
  });

  it("by signing out turns the microphone off, and only its maker sees it again", async () => {
    who = "ana";
    await startRecording();
    who = null;
    libraryView(project);
    await flush();
    expect(tracks[0].stopped).toBe(true);
    expect(document.querySelector(".toast")?.textContent).toBe("Recording stopped. Sign in again to save or discard it.");
    expect(show().textContent).not.toContain("Save to Library");
    who = "ana";
    expect(show().textContent).toContain("Save to Library");
    who = "ben";
    expect(show().textContent).not.toContain("Save to Library");
    expect(libraryBlocksRestart()).toBe(false);
  });
});

describe("a recording begun with nobody signed in", () => {
  const signedInAs = (name: string | null, draw: () => unknown) => { who = name; draw(); };

  it("stops when the first person to sign in signs out, and is theirs", async () => {
    await startRecording();
    signedInAs("ana", show);
    expect(tracks[0].stopped).toBe(false);
    signedInAs(null, () => libraryView(project));
    await flush();
    expect(tracks[0].stopped).toBe(true);
    expect(document.querySelector(".toast")?.textContent).toBe("Recording stopped. Sign in again to save or discard it.");
    signedInAs("ana", show);
    expect(show().textContent).toContain("Save to Library");
    signedInAs("ben", show);
    expect(show().textContent).not.toContain("Save to Library");
    expect(libraryBlocksRestart()).toBe(false);
  });

  // Every other view's redraw calls leaveLibrary.
  it.each([["the Library", show], ["another view", leaveLibrary]])("and finished is theirs too, with %s open as they sign in and out", async (_, draw) => {
    await startRecording();
    press("Stop recording");
    await flush();
    expect(show().textContent).toContain("Save to Library");
    signedInAs("ana", draw);
    signedInAs(null, draw);
    expect(show().textContent).not.toContain("Save to Library");
    signedInAs("ana", show);
    expect(show().textContent).toContain("Save to Library");
    signedInAs("ben", show);
    expect(show().textContent).not.toContain("Save to Library");
    expect(libraryBlocksRestart()).toBe(false);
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

  it("saves a recording once, however often Save is pressed, and offers it again when that fails", async () => {
    await startRecording();
    press("Stop recording");
    await settle();
    const base = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd) => { if (cmd === "library_add") throw new Error("Full"); return base(cmd); });
    // Announced once, and shown once, in the row that stays in sight.
    const says = (words: string) => {
      expect(document.querySelector(".visually-hidden[role=status]")?.textContent).toBe(words);
      expect([...show().querySelectorAll(".lib-status")].map((x) => [x.textContent, x.getAttribute("role"), !!x.closest(".lib-recording")])).toEqual([[words, null, true]]);
    };
    press("Save to Library");
    says("Adding the recording…");
    await settle();
    says("Couldn't add the recording: something went wrong. Try again, and use Report a problem if it keeps happening.");
    vi.spyOn(Blob.prototype, "size", "get").mockReturnValueOnce(26 * 1024 * 1024);
    press("Save to Library");
    says("That recording is too long for the Library (25 MB at most).");
    app.call.mockImplementation(base);
    app.call.mockClear();
    const end = holdAdd();
    const save = () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Save to Library")!;
    show();
    save().click();
    save().click();
    await settle();
    leaveLibrary();
    show();
    expect(save().disabled).toBe(true);
    expect(app.call.mock.calls.filter(([cmd]) => cmd === "library_add")).toHaveLength(1);
    end();
    await settle();
    expect(show().textContent).not.toContain("Save to Library");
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

describe("another add panel while the microphone is on", () => {
  it.each([
    ["Paste content", ".lib-paste"],
    ["Add a URL", ".lib-url"],
  ])("%s opens beside Stop recording, and keeps what was typed when it's pressed", async (open, box) => {
    await startRecording();
    press(open);
    show().querySelector<HTMLInputElement>(box)!.value = "words";
    press("Stop recording");
    await flush();
    expect(tracks[0].stopped).toBe(true);
    expect(show().querySelector<HTMLInputElement>(box)?.value).toBe("words");
    // What was recorded waits in sight, never dropped or left behind the form.
    press("Discard");
    expect(show().textContent).not.toContain("Discard");
  });

  it("pressing Record audio again leaves Stop recording there", async () => {
    await startRecording();
    expect(show().textContent).not.toContain("Start recording");
    press("Record audio");
    expect(show().textContent).toContain("Stop recording");
    expect(show().querySelectorAll('.lib-add[aria-expanded="true"]')).toHaveLength(1);
  });

  it("Stop recording keeps focus when it's drawn again, and hands it to the recording, not to Save", async () => {
    pressStart();
    const start = [...document.querySelectorAll("button")].find((b) => b.textContent === "Start recording")!;
    grant!();
    await flush();
    [...show().querySelectorAll("button")].find((b) => b.textContent === "Stop recording")!.focus();
    keepingFocus(show);
    expect(document.activeElement?.textContent).toBe("Stop recording");
    (document.activeElement as HTMLElement).click();
    await flush();
    keepingFocus(show);
    // happy-dom focuses anything; a browser only a group with a tabindex.
    expect(document.activeElement?.matches('[aria-label="Finished recording"][tabindex="-1"]')).toBe(true);
    // One waiting is never recorded over.
    start.click();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it.each(["Save to Library", "Discard"])("%s hands focus to Record audio once the recording is gone", async (name) => {
    app.render.mockImplementation(() => keepingFocus(show));
    await startRecording();
    press("Stop recording");
    await flush();
    const b = [...show().querySelectorAll("button")].find((x) => x.textContent === name)!;
    if (name !== "Discard") app.call.mockResolvedValueOnce({ id: "n1", kind: "audio", title: "Saved", added_at: 0 } as never);
    b.focus();
    b.click();
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Record audio"));
    app.render.mockReset();
  });

  it("a file read for memories closes neither the recording nor the form opened meanwhile", async () => {
    let read = (_: ArrayBuffer) => {};
    const file = Object.assign(new File(["words"], "notes.md"), { arrayBuffer: () => new Promise<ArrayBuffer>((r) => (read = r)) });
    press("Find memories in a file");
    const input = show().querySelector<HTMLInputElement>('input[accept=".txt,.md,.pdf"]')!;
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change"));
    await startRecording();
    press("Paste content");
    read(new TextEncoder().encode("words").buffer as ArrayBuffer);
    await flush();
    expect(app.call).toHaveBeenCalledWith("library_add", expect.anything());
    expect(show().textContent).toContain("Stop recording");
    expect(show().querySelector(".lib-paste")).not.toBeNull();
  });
});

describe("Library recording and Stop", () => {
  it("closes the Record panel when the Library is left, as the recording ends with it", () => {
    press("Record audio");
    leaveLibrary();
    expect(show().textContent).not.toContain("Start recording");
  });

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
