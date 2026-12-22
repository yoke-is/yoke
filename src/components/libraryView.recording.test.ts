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
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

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

describe("a recording a reload handed back", () => {
  const kept = (projectId: string, at: number) => ({ project: projectId, place: "library-recording", key: projectId, text: JSON.stringify({ mime: "audio/webm", data: "eA==", length: 3, at }) });
  const other = { id: "p2", name: "Other", folder: "/", kitchen: { host: "local", name: "p2" } } as never;

  it("waits through other screens and another project until its own project's Library shows it", async () => {
    const { restore } = await import("../carry");
    // Back on Chat, with another project's Library open next: neither drops it.
    restore([kept("p1", 1), kept("p2", 2)]);
    leaveLibrary();
    document.body.replaceChildren(libraryView(other));
    expect(document.body.textContent).toContain("Save to Library");
    leaveLibrary();
    expect(show().textContent).toContain("Save to Library");
    press("Discard");
    expect(show().textContent).not.toContain("Save to Library");
  });

  it("waits behind the one shown, and neither is dropped", async () => {
    const { restore, handOver } = await import("../carry");
    const recordings = async () => (await handOverItems(handOver)).filter((c) => c.place === "library-recording" && c.project === "p1").length;
    restore([kept("p1", 1), kept("p1", 2)]);
    restore([kept("p1", 2)]);
    expect(await recordings()).toBe(2);
    expect(show().textContent).toContain("Save to Library");
    expect(await recordings()).toBe(2);
    press("Discard");
    expect(show().textContent).toContain("Save to Library");
    press("Discard");
    expect(show().textContent).not.toContain("Save to Library");
  });

  it("goes across the next reload too while its Library hasn't opened", async () => {
    const { restore, handOver } = await import("../carry");
    restore([kept("p2", 2)]);
    leaveLibrary();
    const given = await handOverItems(handOver);
    expect(given.filter((c) => c.place === "library-recording").map((c) => c.project)).toEqual(["p2"]);
  });
});

describe("words typed into the Library's forms, across a reload", () => {
  it("go with the reload, and come back in the same form when that Library opens", async () => {
    const { restore, handOver } = await import("../carry");
    press("Paste content");
    const pasted = show().querySelector<HTMLTextAreaElement>('textarea[aria-label="Content to add"]')!;
    pasted.value = "Notes from the call";
    const given = await handOverItems(handOver);
    const mine = given.filter((c) => c.place === "library-fields") as unknown as { project: string; text: string }[];
    expect(mine.map((c) => [c.project, JSON.parse(c.text)])).toEqual([["p1", { paste: "Notes from the call", title: "", url: "", adder: "paste" }]]);
    // A project whose Library this window hasn't drawn yet gets them when it does.
    const later = { id: "p3", name: "Later", folder: "/", kitchen: { host: "local", name: "p3" } } as never;
    restore([{ project: "p3", place: "library-fields", key: "p3", text: JSON.stringify({ paste: "", title: "", url: "https://example.com/spec", adder: "url" }) }]);
    document.body.replaceChildren(libraryView(later));
    expect(document.body.querySelector<HTMLInputElement>('input[aria-label="Web address"]')?.value).toBe("https://example.com/spec");
    pasted.value = "";
  });

  it("are all kept when two reloads carried some before that Library was drawn", async () => {
    const { restore } = await import("../carry");
    const typed = (paste: string, title: string) => ({ project: "p4", place: "library-fields", key: "p4", text: JSON.stringify({ paste, title, url: "", adder: "paste" }) });
    restore([typed("First words", "Notes"), typed("Later words", "Notes")]);
    document.body.replaceChildren(libraryView({ id: "p4", name: "Twice", folder: "/", kitchen: { host: "local", name: "p4" } } as never));
    expect(document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Content to add"]')?.value).toBe("First words\nLater words");
  });

  it("go into a Library already drawn, after the words typed there since", async () => {
    const { restore } = await import("../carry");
    show();
    restore([{ project: "p1", place: "library-fields", key: "p1", text: JSON.stringify({ paste: "Carried words", title: "", url: "", adder: "paste" }) }]);
    const box = show().querySelector<HTMLTextAreaElement>('textarea[aria-label="Content to add"]')!;
    expect(box.value).toBe("Carried words");
    box.value = "";
  });
});

/** What `handOver` gives the core, read from the call it makes. */
async function handOverItems(handOver: () => Promise<void>) {
  const { invoke } = await import("@tauri-apps/api/core");
  const spy = vi.mocked(invoke);
  spy.mockClear();
  await handOver();
  const call = spy.mock.calls.find((c) => c[0] === "drafts_keep");
  return ((call?.[1] as { drafts?: { project: string; place: string }[] })?.drafts ?? []);
}

describe("the microphone prompt", () => {
  it("doesn't promise audio stays on this Mac, since a shared Library keeps recordings on the host's", () => {
    const plist = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../src-tauri/Info.plist"), "utf8");
    const prompt = plist.match(/<key>NSMicrophoneUsageDescription<\/key>\s*<string>([^<]*)<\/string>/)?.[1] ?? "";
    expect(prompt).not.toMatch(/never leaves/i);
    expect(prompt).toMatch(/Library/);
  });
});
