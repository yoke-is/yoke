// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
/** What a command does in this test; null for one it doesn't name. */
let answers: Record<string, (args: Record<string, unknown>) => unknown> = {};
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => answers[cmd]?.(args) ?? null) }));
const project = (id: string) => ({ id, name: id, folder: "/", kitchen: { host: "local", name: id }, chief: "AD" }) as never;
const NO_NOTE = { repository: null, methods: [], instructions: null, warnings: [], needs_instructions: true };
const ADDED = { id: "n", kind: "text", title: "T", mime: "text/plain", size: 1, excerpt: "", added_by: "AD", added_at: 1 };
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  store.clear();
  answers = { library_list: () => [], deploy_inspect: () => NO_NOTE };
  vi.resetModules();
});

/** The Library and the Deploy tab of `id`, as a window just opened shows them; `restart` first closes the last one. */
async function open(id = "p", restart = false) {
  if (restart) vi.resetModules();
  const { state } = await import("./app");
  state.role = "host";
  const { libraryView } = await import("./components/libraryView");
  const { deployView } = await import("./components/deployView");
  const p = project(id);
  const draw = () => document.body.replaceChildren(libraryView(p), deployView(p));
  draw();
  await vi.waitFor(() => { draw(); expect(document.querySelector(".deploy-note-text")).not.toBeNull(); });
  const box = (of: string) => { draw(); return document.querySelector<HTMLTextAreaElement>(of); };
  return {
    box,
    value: (of: string) => box(of)?.value,
    type: (of: string, words: string) => { const b = box(of)!; b.value = words; b.dispatchEvent(new Event("input")); },
    press: async (label: string) => { draw(); [...document.querySelectorAll("button")].find((b) => b.textContent === label)!.click(); await tick(); await tick(); draw(); },
  };
}

it("words typed in the Library's forms and the deployment note are there after a restart, each in its own project", async () => {
  const s = await open();
  await s.press("Paste content");
  s.type(".lib-paste", "Notes from Monday");
  s.type(".lib-title", "Monday");
  await s.press("Add a URL");
  s.type(".lib-url", "https://example.com/plan");
  s.type(".deploy-note-text", "Ships by hand");
  const back = await open("p", true);
  expect([back.value(".lib-paste"), back.value(".lib-title")], "the form opens by itself").toEqual(["Notes from Monday", "Monday"]);
  expect([back.value(".deploy-note-text"), back.box(".deploy-note-write")!.hasAttribute("open")]).toEqual(["Ships by hand", true]);
  await back.press("Add a URL · not added yet");
  expect(back.value(".lib-url")).toBe("https://example.com/plan");
  const other = await open("another-p");
  expect(other.box(".lib-paste")).toBeNull();
  expect(other.value(".deploy-note-text")).toBe("");
  await other.press("Paste content");
  expect([other.value(".lib-paste"), other.value(".lib-title")]).toEqual(["", ""]);
});

const EARLIER = { ...ADDED, id: "m1", title: "The moment" };
const FOLLOW = '[aria-label="Write a follow-up to The moment"]';
const follows = () => document.querySelector(".lib-follow-panel")?.getAttribute("aria-label");

it("a follow-up being written is there after a restart with its link, and goes once added or cancelled", async () => {
  answers.library_list = () => [EARLIER];
  const added: unknown[] = [];
  answers.library_add = ({ item }) => (added.push(item), ADDED);
  const s = await open();
  s.box(FOLLOW)!.click();
  s.type(".lib-follow-panel .lib-paste", "It still holds");
  s.type(".lib-follow-panel .lib-title", "Next day");
  const back = await open("p", true);
  expect([back.value(".lib-follow-panel .lib-paste"), back.value(".lib-follow-panel .lib-title"), follows()]).toEqual(["It still holds", "Next day", "Follow-up to The moment"]);
  await back.press("Add follow-up");
  expect(added).toEqual([{ kind: "text", title: "Next day", titled: true, text: "It still holds", follows: "m1" }]);
  expect((await open("p", true)).box(".lib-follow-panel")).toBeNull();
  expect(store.size, "nothing is kept").toBe(0);

  const again = await open("p", true);
  again.box(FOLLOW)!.click();
  again.type(".lib-follow-panel .lib-paste", "Not this");
  await again.press("Cancel");
  expect((await open("p", true)).box(".lib-follow-panel")).toBeNull();
  expect(store.size, "nothing is kept").toBe(0);
});

it("a follow-up comes back without a link after Don't link, and not at all when nothing was typed", async () => {
  answers.library_list = () => [EARLIER];
  const s = await open();
  s.box(FOLLOW)!.click();
  const back = await open("p", true);
  expect(back.box(".lib-follow-panel")).toBeNull();
  back.box(FOLLOW)!.click();
  back.type(".lib-follow-panel .lib-paste", "On its own");
  await back.press("Don't link");
  const last = await open("p", true);
  expect([last.value(".lib-follow-panel .lib-paste"), follows()]).toEqual(["On its own", "New note"]);
});

it("the web address form opens by itself when only an address was typed", async () => {
  const s = await open();
  await s.press("Add a URL");
  s.type(".lib-url", "https://example.com");
  expect((await open("p", true)).value(".lib-url")).toBe("https://example.com");
});

it("words added, saved or cleared are gone after a restart; refused ones stay", async () => {
  answers.library_add = () => { throw { kind: "invalid", message: "No room." }; };
  answers.deploy_note_save = answers.library_add;
  const s = await open();
  await s.press("Paste content");
  s.type(".lib-paste", "Notes");
  s.type(".lib-title", "Title");
  s.type(".deploy-note-text", "By hand");
  await s.press("Add to Library");
  await s.press("Save note");
  const refused = await open("p", true);
  expect([refused.value(".lib-paste"), refused.value(".lib-title"), refused.value(".deploy-note-text")]).toEqual(["Notes", "Title", "By hand"]);
  answers.library_add = () => ADDED;
  answers.deploy_note_save = () => null;
  await refused.press("Add to Library");
  await refused.press("Save note");
  await refused.press("Add a URL");
  refused.type(".lib-url", "https://example.com");
  refused.type(".lib-url", "");
  const back = await open("p", true);
  expect([back.box(".lib-paste"), back.box(".lib-url"), back.value(".deploy-note-text")]).toEqual([null, null, ""]);
});

it("a cancelled form's words stay until Yoke quits, and are kept again once it is opened", async () => {
  const s = await open();
  await s.press("Paste content");
  s.type(".lib-title", "Monday");
  s.type(".lib-paste", "Notes");
  s.type(".deploy-note-text", "By hand");
  await s.press("Cancel");
  expect(JSON.parse(store.get("yoke.settings-drafts")!)).toEqual({ "deploy-note:p": "By hand" });
  await s.press("Paste content");
  expect([s.value(".lib-title"), s.value(".lib-paste")]).toEqual(["Monday", "Notes"]);
  const back = await open("p", true);
  expect([back.value(".lib-title"), back.value(".lib-paste")], "opened again before the restart").toEqual(["Monday", "Notes"]);
  await back.press("Cancel");
  const later = await open("p", true);
  expect(later.box(".lib-paste"), "cancelled before the restart").toBeNull();
  await later.press("Paste content");
  expect([later.value(".lib-title"), later.value(".lib-paste")]).toEqual(["", ""]);
  await later.press("Add a URL");
  later.type(".lib-url", "https://example.com");
  await later.press("Cancel");
  expect((await open("p", true)).box(".lib-url")).toBeNull();
});

it("a project left and joined again starts with empty forms", async () => {
  const s = await open();
  await s.press("Paste content");
  s.type(".lib-paste", "Notes");
  (await import("./settingsDrafts")).forgetProjectDrafts("p");
  (await import("./components/libraryView")).forgetLibrary("p");
  expect(s.box(".lib-paste")).toBeNull();
  await s.press("Paste content");
  expect(s.value(".lib-paste")).toBe("");
});

it("words typed while an add is being saved are the ones kept", async () => {
  let done!: (item: unknown) => void;
  answers.library_add = () => new Promise((r) => (done = r));
  const s = await open();
  await s.press("Paste content");
  s.type(".lib-paste", "first");
  await s.press("Add to Library");
  s.type(".lib-paste", "second");
  done(ADDED);
  await tick();
  await tick();
  expect((await open("p", true)).value(".lib-paste")).toBe("second");
});

it("an added link is gone after a restart", async () => {
  answers.library_add = () => ADDED;
  const s = await open();
  await s.press("Add a URL");
  s.type(".lib-url", "https://example.com");
  await s.press("Add link");
  expect((await open("p", true)).box(".lib-url")).toBeNull();
});

it("a closed form with words waiting in it says so on its button, until they are added, cleared or cancelled", async () => {
  const buttons = () => [...document.querySelectorAll(".lib-add")].map((b) => b.textContent).filter((t) => /Paste|URL/.test(t!));
  const s = await open();
  await s.press("Add a URL");
  s.type(".lib-url", "https://example.com");
  await s.press("Paste content");
  s.type(".lib-title", "Monday");
  const back = await open("p", true);
  expect(back.value(".lib-title")).toBe("Monday");
  expect(buttons(), "the open form shows its own words").toEqual(["Paste content", "Add a URL · not added yet"]);
  await back.press("Add a URL · not added yet");
  expect(back.value(".lib-url")).toBe("https://example.com");
  expect(buttons()).toEqual(["Paste content · not added yet", "Add a URL"]);
  await back.press("Cancel");
  expect(buttons()).toEqual(["Paste content · not added yet", "Add a URL"]);
  await back.press("Paste content · not added yet");
  back.type(".lib-title", "");
  await back.press("Paste content");
  expect(buttons()).toEqual(["Paste content", "Add a URL"]);
});

it("the deployment note stays as saved, and can't be changed, until its form goes", async () => {
  const s = await open();
  s.type(".deploy-note-text", "By hand");
  let inspected!: (found: unknown) => void;
  answers.deploy_note_save = () => null;
  answers.deploy_inspect = () => new Promise((r) => (inspected = r));
  await s.press("Save note");
  const box = s.box(".deploy-note-text")!;
  expect([box.readOnly, box.value, s.box(".deploy-note-save")!.textContent]).toEqual([true, "By hand", "Saved"]);
  expect(store.size, "saved, so no longer kept").toBe(0);
  inspected({ ...NO_NOTE, instructions: "By hand", needs_instructions: false });
  await tick();
  await tick();
  expect(s.box(".deploy-note-text")).toBeNull();
  expect(store.size).toBe(0);
});

it("a saved deployment note's form is empty and can be typed in when the project can't be inspected again", async () => {
  const s = await open();
  s.type(".deploy-note-text", "By hand");
  answers.deploy_note_save = () => null;
  answers.deploy_inspect = () => { throw { kind: "failed", message: "Offline." }; };
  await s.press("Save note");
  const box = s.box(".deploy-note-text")!;
  expect([box.readOnly, box.value]).toEqual([false, ""]);
});

it("a saved deployment note's form closes when the project can't be inspected again, though it was drawn open meanwhile", async () => {
  const s = await open();
  s.type(".deploy-note-text", "By hand");
  let failed!: (e: unknown) => void;
  answers.deploy_note_save = () => null;
  answers.deploy_inspect = () => new Promise((_, no) => (failed = no));
  await s.press("Save note");
  const form = s.box(".deploy-note-write") as unknown as HTMLDetailsElement;
  expect(form.open, "as saved, until it is read back").toBe(true);
  form.dispatchEvent(new Event("toggle")); // As a browser does for one drawn open.
  failed({ kind: "failed", message: "Offline." });
  await tick();
  await tick();
  expect((s.box(".deploy-note-write") as unknown as HTMLDetailsElement).open).toBe(false);
  form.dispatchEvent(new Event("toggle")); // The replaced form's own can come after that.
  expect((s.box(".deploy-note-write") as unknown as HTMLDetailsElement).open).toBe(false);
  const shown = s.box(".deploy-note-write") as unknown as HTMLDetailsElement;
  shown.open = true;
  shown.dispatchEvent(new Event("toggle"));
  expect((s.box(".deploy-note-write") as unknown as HTMLDetailsElement).open, "opened by hand").toBe(true);
});

it("the deployment note can't be changed while it is being saved, and can when that fails", async () => {
  let fail!: (e: unknown) => void;
  answers.deploy_note_save = () => new Promise((_, no) => (fail = no));
  const s = await open();
  s.type(".deploy-note-text", "By hand");
  await s.press("Save note");
  expect([s.box(".deploy-note-text")!.readOnly, s.box(".deploy-note-save")!.textContent]).toEqual([true, "Saving…"]);
  fail({ kind: "invalid", message: "No room." });
  await tick();
  await tick();
  expect([s.box(".deploy-note-text")!.readOnly, s.value(".deploy-note-text")]).toEqual([false, "By hand"]);
});

it("words too long for the window's storage aren't written there, and leave no older ones behind", async () => {
  const s = await open();
  await s.press("Paste content");
  s.type(".lib-title", "Log");
  s.type(".lib-paste", "a".repeat(200_000));
  expect((await open("p", true)).value(".lib-paste")).toHaveLength(200_000);
  const more = await open();
  more.type(".lib-paste", "a".repeat(200_001));
  expect(more.value(".lib-paste")).toHaveLength(200_001);
  const back = await open("p", true);
  expect([back.value(".lib-paste"), back.value(".lib-title")]).toEqual(["", "Log"]);
});

it.each(["removeProject", "forgetMac"] as const)("%s takes the project's unsent words with it once it is removed, and no other's", async (remove) => {
  const drafts = () => JSON.parse(store.get("yoke.settings-drafts") ?? "{}");
  store.set("yoke.settings-drafts", JSON.stringify({ guidelines: "G", "library-paste:p": "P", "deploy-note:p": "D", "library-url:another-p": "U" }));
  const app = await import("./app");
  answers = { remove_project: () => { throw { kind: "failed", message: "The disk is busy." }; }, list_projects: () => [] };
  await app[remove](project("p"));
  expect(Object.keys(drafts())).toHaveLength(4);
  answers.remove_project = () => null;
  await app[remove](project("p"));
  expect(drafts()).toEqual({ guidelines: "G", "library-url:another-p": "U" });
});

it("a browser keeps the words only while its tab is open", async () => {
  vi.doMock("./platform", () => ({ browserGuest: true }));
  try {
    const kept = await import("./settingsDrafts");
    kept.keepSettingsDraft("library-paste:p", "Notes");
    expect([kept.settingsDraft("library-paste:p"), store.size]).toEqual(["Notes", 0]);
    vi.resetModules();
    expect((await import("./settingsDrafts")).settingsDraft("library-paste:p")).toBeUndefined();
  } finally {
    vi.doUnmock("./platform");
  }
});
