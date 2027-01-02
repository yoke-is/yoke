// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { EditVersion, LibraryItem, UndoEdit } from "../libraryLogic";

const file = (id: string, title: string, more: Partial<LibraryItem> = {}): LibraryItem => ({ id, kind: "file", title, mime: "application/pdf", size: 1, excerpt: "", file: `${id}.pdf`, added_by: "AD", added_at: 1, ...more });
let shelf: LibraryItem[] = [];
/** Ids whose change the host refuses. */
let refused = new Set<string>();
const call = vi.fn(async (cmd: string, a: { item: string; change: { labels: string[]; title?: string; expected: EditVersion }; edit: UndoEdit }): Promise<unknown> => {
  if (cmd === "library_list") return shelf;
  if (cmd !== "library_edit" && cmd !== "library_restore") return null;
  if (refused.has(a.item)) throw { kind: "invalid", message: "This item has changed." };
  const labels = cmd === "library_edit" ? a.change.labels : a.edit.before.labels;
  shelf = shelf.map((i) => (i.id === a.item ? { ...i, labels } : i));
  return shelf.find((i) => i.id === a.item);
});
const app = { call, render: vi.fn(), setView: vi.fn(), state: { role: "host", joined: [] as { room: string; access: string }[], projects: [] } };
vi.mock("../app", () => app);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };

let view: typeof import("./libraryView");
const draw = () => document.body.replaceChildren(view.libraryView(p as never));
const $ = (s: string) => document.querySelector<HTMLElement>(s)!;
const named = (name: string) => [...document.querySelectorAll<HTMLElement>("button, input")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name)!;
const titles = () => [...document.querySelectorAll(".lib-name")].map((n) => n.textContent);
const labelsOn = (id: string) => [...document.querySelectorAll(`[data-item="${id}"] .lib-label`)].map((n) => n.textContent);
const settle = () => new Promise((r) => setTimeout(r));

beforeEach(async () => {
  vi.resetModules();
  call.mockClear();
  refused = new Set();
  app.state.role = "host";
  app.state.joined = [];
  shelf = [file("a", "Plan", { labels: ["Launch"] }), file("b", "Shot", { mime: "image/png", file: "b.png", labels: ["Launch", "Q1"] }), file("c", "Page", { mime: "text/html", file: "c.html" })];
  app.render.mockReset();
  view = await import("./libraryView");
  app.render.mockImplementation(draw);
  draw();
  await vi.waitFor(() => expect(titles()).toHaveLength(3));
});

it("shows an item's labels in every view", () => {
  for (const d of ["Compact", "Normal", "Expanded"]) {
    named(d).click();
    expect([labelsOn("a"), labelsOn("b"), labelsOn("c")], d).toEqual([["Launch"], ["Image", "Launch", "Q1"], ["HTML"]]);
  }
});

it("labels what a message carries Attached, sent or still in the message box, and takes it off after", async () => {
  shelf = [file("a", "Plan", { attached: true, copied_from: "/u/plan.pdf" }), file("b", "Notes", { copied_from: "/u/notes.pdf" }), file("c", "Idea", { draft: true })];
  const at = await import("./attachments");
  const { open } = await import("@tauri-apps/plugin-dialog");
  const read = call.getMockImplementation()!;
  call.mockImplementation(async (cmd, a) => (cmd === "chat_attach" ? { path: "/u/notes.pdf", name: "notes.pdf" } : read(cmd, a)));
  view.forgetLibrary("p");
  draw();
  await vi.waitFor(() => expect(titles()).toEqual(["Plan", "Notes", "Idea"]));
  expect(["a", "b", "c"].map(labelsOn)).toEqual([["Attached"], [], ["Draft"]]);
  vi.mocked(open).mockResolvedValue(["/u/notes.pdf"] as never);
  await at.attachFile(p as never);
  expect(labelsOn("b")).toEqual(["Attached"]);
  $('[data-item="b"] .lib-label').click();
  expect([titles(), $(".lib-count").textContent]).toEqual([["Plan", "Notes"], "2 of 3 items"]);
  at.sentWith("p", at.messageFor("p", ""));
  draw();
  expect([titles(), labelsOn("b")]).toEqual([["Plan"], []]);
  call.mockImplementation(read);
});

it("narrows the list by label, from an item or the list of labels, and says so", () => {
  $('[data-item="a"] .lib-label').click();
  expect([titles(), $(".lib-count").textContent]).toEqual([["Plan", "Shot"], "2 of 3 items"]);
  named("Labels").click();
  const search = named("Find a label") as HTMLInputElement;
  search.value = "q";
  search.dispatchEvent(new Event("input"));
  const picks = [...document.querySelectorAll<HTMLElement>(".lib-label-pick")];
  expect(picks.map((b) => b.textContent)).toEqual(["Q11 item"]);
  picks[0].click();
  expect(titles()).toEqual(["Shot"]);
  named("Clear").click();
  expect(titles()).toHaveLength(3);
});

it("shows an item opened from elsewhere, though the labels chosen would hide it", () => {
  $('[data-item="a"] .lib-label').click();
  view.openLibraryItem("p", "c");
  draw();
  expect(titles()).toContain("Page");
});

it("labels an item from its form, offering the labels in use", async () => {
  named("Label Page").click();
  expect((document.activeElement as HTMLElement).getAttribute("aria-label")).toBe("Labels");
  named("Add the label Launch").click();
  const field = $(".lib-labels-field input") as HTMLInputElement;
  expect(field.value).toBe("Launch");
  field.value += ", new, NEW";
  named("Save").click();
  await settle();
  expect(call).toHaveBeenCalledWith("library_edit", { id: "p", item: "c", change: { labels: ["Launch", "new"], expected: { labels: [] } } });
  expect(labelsOn("c")).toEqual(["HTML", "Launch", "new"]);
  named("Undo").click();
  await settle();
  expect(labelsOn("c")).toEqual(["HTML"]);
});

it("renames a label on every item, keeps the filter on it, and undoes that", async () => {
  $('[data-item="a"] .lib-label').click();
  named("Labels").click();
  named("Rename the label Launch").click();
  (named("New name for the label Launch") as HTMLInputElement).value = "Release";
  named("Save").click();
  await settle();
  expect([labelsOn("a"), labelsOn("b"), titles()]).toEqual([["Release"], ["Image", "Release", "Q1"], ["Plan", "Shot"]]);
  expect(document.body.textContent).toContain("Renamed the label Launch to Release on 2 items.");
  named("Undo").click();
  await settle();
  expect(shelf.map((i) => i.labels)).toEqual([["Launch"], ["Launch", "Q1"], undefined]);
  expect(titles()).toEqual(["Plan", "Shot"]);
});

it("says how far taking a label off got when an item refuses it, and undoes that much", async () => {
  refused.add("b");
  named("Labels").click();
  named("Take the label Launch off 2 items").click();
  await settle();
  expect($('[role="alert"]').textContent).toContain("Couldn't take off the label Launch on 1 of 2 items");
  expect(document.body.textContent).toContain("Took the label Launch off 1 item.");
  named("Undo").click();
  await settle();
  expect(shelf[0].labels).toEqual(["Launch"]);
});

it("undoes both tries when a rename goes through on the second", async () => {
  refused.add("b");
  const rename = async () => {
    (named("New name for the label Launch") as HTMLInputElement).value = "Release";
    named("Save").click();
    await settle();
  };
  named("Labels").click();
  named("Rename the label Launch").click();
  await rename();
  expect($('[role="alert"]').textContent).toContain("Couldn't rename the label Launch on 1 of 2 items");
  refused.clear();
  await rename();
  expect(document.body.textContent).toContain("Renamed the label Launch to Release on 2 items.");
  named("Undo").click();
  await settle();
  expect(shelf.map((i) => i.labels)).toEqual([["Launch"], ["Launch", "Q1"], undefined]);
});

it("counts a second try once per item when only a label's case changes, with Undo off meanwhile", async () => {
  shelf = [file("a", "Plan", { labels: ["launch"] }), file("b", "Shot", { labels: ["Launch"] })];
  view.forgetLibrary("p");
  draw();
  await vi.waitFor(() => expect(titles()).toHaveLength(2));
  refused.add("b");
  named("Labels").click();
  named("Rename the label launch").click();
  (named("New name for the label launch") as HTMLInputElement).value = "LAUNCH";
  named("Save").click();
  await settle();
  refused.clear();
  named("Save").click();
  expect((named("Undo") as HTMLButtonElement).disabled).toBe(true);
  await settle();
  expect(document.body.textContent).toContain("Renamed the label launch to LAUNCH on 2 items.");
  expect(shelf.map((i) => i.labels)).toEqual([["LAUNCH"], ["LAUNCH"]]);
  // A filter picked on the new name after the rename goes back with it.
  $('[data-item="a"] .lib-label').click();
  named("Undo").click();
  await settle();
  expect([$(".lib-chosen").textContent, titles()]).toEqual(["Labelledlaunch", ["Plan", "Shot"]]);
  expect(shelf.map((i) => i.labels)).toEqual([["launch"], ["Launch"]]);
});

it("merges a label into one its items already have, leaving a filter on that one alone", async () => {
  $('[data-item="a"] .lib-label').click();
  named("Labels").click();
  named("Rename the label Q1").click();
  (named("New name for the label Q1") as HTMLInputElement).value = "Launch";
  named("Save").click();
  await settle();
  expect(labelsOn("b")).toEqual(["Image", "Launch"]);
  named("Undo").click();
  await settle();
  expect(labelsOn("b")).toEqual(["Image", "Launch", "Q1"]);
  expect([$(".lib-chosen").textContent, titles()]).toEqual(["LabelledLaunch", ["Plan", "Shot"]]);
});

it.each([
  ["before the rename, on the old name", "Q1", "launch", null, "LabelledQ1", ["Shot", "Page"]],
  ["before the rename, on the new name in another case", "Launch", "launch", null, "LabelledLaunch", ["Plan", "Shot"]],
  ["since the rename, on a name other items keep", null, "launch", "Launch", "LabelledLaunch", ["Plan", "Shot"]],
  ["since the rename, on a name only it gave", null, "Release", "Release", "LabelledQ1", ["Shot", "Page"]],
] as const)("puts a filter right on Undo when it was picked %s", async (_when, first, to, then, chip, shown) => {
  shelf = [shelf[0], shelf[1], file("c", "Page", { labels: ["Q1"] })];
  view.forgetLibrary("p");
  draw();
  await vi.waitFor(() => expect(labelsOn("c")).toEqual(["Q1"]));
  const pick = (label: string) => [...document.querySelectorAll<HTMLElement>(".lib-item .lib-label")].find((b) => b.textContent === label)!.click();
  if (first) pick(first);
  named("Labels").click();
  named("Rename the label Q1").click();
  (named("New name for the label Q1") as HTMLInputElement).value = to;
  named("Save").click();
  await settle();
  if (then) pick(then);
  named("Undo").click();
  await settle();
  expect([$(".lib-chosen").textContent, titles()]).toEqual([chip, shown]);
});

it("takes a filter picked on the new name while the rename was saving back on Undo", async () => {
  const answer = call.getMockImplementation()!;
  let go!: () => void;
  const held = new Promise<void>((r) => (go = r));
  call.mockImplementation(async (cmd, a) => {
    if (cmd === "library_edit" && a.item === "b") await held;
    return answer(cmd, a);
  });
  named("Labels").click();
  named("Rename the label Launch").click();
  (named("New name for the label Launch") as HTMLInputElement).value = "Release";
  named("Save").click();
  await settle();
  // Each item is drawn as it is saved only on a redraw, such as the list's own refresh.
  draw();
  $('[data-item="a"] .lib-label').click();
  go();
  await settle();
  expect($(".lib-chosen").textContent).toBe("LabelledRelease");
  named("Undo").click();
  await settle();
  expect([$(".lib-chosen").textContent, titles()]).toEqual(["LabelledLaunch", ["Plan", "Shot"]]);
  call.mockImplementation(answer);
});

it("keeps the rename form and one Undo when the items spell the label differently", async () => {
  shelf = [file("a", "Plan", { labels: ["launch"] }), file("b", "Shot", { labels: ["Launch"] })];
  view.forgetLibrary("p");
  draw();
  await vi.waitFor(() => expect(titles()).toHaveLength(2));
  refused.add("b");
  named("Labels").click();
  named("Rename the label launch").click();
  (named("New name for the label launch") as HTMLInputElement).value = "Release";
  named("Save").click();
  await settle();
  refused.clear();
  named("Save").click();
  await settle();
  expect(document.body.textContent).toContain("Renamed the label launch to Release on 2 items.");
  $('[data-item="a"] .lib-label').click();
  named("Undo").click();
  await settle();
  expect(shelf.map((i) => i.labels)).toEqual([["launch"], ["Launch"]]);
  expect(titles()).toEqual(["Plan", "Shot"]);
});

it("leaves an item's labels out of a change to its title, however others spell them", async () => {
  shelf = [file("a", "Plan", { labels: ["image"] }), file("b", "Shot", { mime: "image/png", file: "b.png" })];
  view.forgetLibrary("p");
  draw();
  await vi.waitFor(() => expect(labelsOn("a")).toEqual(["image"]));
  named("Label Plan").click();
  ($(".lib-editor .lib-title") as HTMLInputElement).value = "Plan 2";
  named("Save").click();
  await settle();
  expect(call).toHaveBeenCalledWith("library_edit", { id: "p", item: "a", change: { title: "Plan 2", expected: { title: "Plan" } } });
});

it("moves focus to the next item shown, not a filtered-out one, after Remove", async () => {
  shelf = [file("a", "Plan", { labels: ["Launch"] }), file("c", "Page"), file("b", "Shot", { labels: ["Launch"] })];
  view.forgetLibrary("p");
  draw();
  await vi.waitFor(() => expect(titles()).toEqual(["Plan", "Page", "Shot"]));
  $('[data-item="a"] .lib-label').click();
  $('[data-item="a"] .lib-remove').click();
  await settle();
  expect(document.activeElement).toBe($('[data-item="b"] .lib-remove'));
});

it("lets someone who can't change items filter by label only", () => {
  app.state.role = "guest";
  app.state.joined = [{ room: "p", access: "viewer" }];
  draw();
  named("Labels").click();
  expect(document.querySelectorAll(".lib-label-pick")).toHaveLength(4);
  expect([named("Rename the label Launch"), named("Label Page")]).toEqual([undefined, undefined]);
});

it("keeps a filter chosen while a rename is being saved, and starts no second change", async () => {
  const answer = call.getMockImplementation()!;
  let go!: () => void;
  const held = new Promise<void>((r) => (go = r));
  call.mockImplementation(async (cmd, a) => {
    if (cmd === "library_edit") await held;
    return answer(cmd, a);
  });
  named("Labels").click();
  named("Rename the label Launch").click();
  (named("New name for the label Launch") as HTMLInputElement).value = "Release";
  named("Save").click();
  expect([named("Saving…"), named("Take the label Q1 off 1 item")].map((b) => (b as HTMLButtonElement).disabled)).toEqual([true, true]);
  $('[data-item="b"] .lib-label:nth-child(3)').click();
  go();
  await settle();
  await settle();
  expect([$(".lib-chosen").textContent, titles(), labelsOn("b")]).toEqual(["LabelledQ1", ["Shot"], ["Image", "Release", "Q1"]]);
  call.mockImplementation(answer);
});


it("opens past sketches with only Sketch chosen, clearing a stale text search", async () => {
  shelf.push(file("d", "Layout sketch", { labels: ["Sketch"], mime: "image/png", file: "d.png" }));
  view.keptInLibrary("p", shelf.at(-1)!);
  draw();
  await vi.waitFor(() => expect(titles()).toHaveLength(4));
  $('[data-item="a"] .lib-label').click();
  const search = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  search.value = "Plan";
  search.dispatchEvent(new Event("input"));
  view.openSketchLibrary("p");
  draw();
  expect(app.setView).toHaveBeenCalledWith("library");
  expect(titles()).toEqual(["Layout sketch"]);
});

/** Presses Return on `field`, then Escape, as an input method's word takes them; then Return alone. */
const typeWord = (field: HTMLInputElement, word: string) => {
  const press = (key: string, keyCode = 0) => field.dispatchEvent(new KeyboardEvent("keydown", { key, keyCode, bubbles: true }));
  const edits = () => call.mock.calls.filter(([c]) => c === "library_edit").map(([, a]) => a.change);
  field.value = word;
  press("Enter", 229);
  press("Escape", 229);
  expect([field.isConnected, edits()]).toEqual([true, []]);
  press("Enter");
  return edits;
};

it.each([
  ["title", "Title", { title: "東京" }],
  ["labels", "Labels", { labels: ["東京"] }],
])("saves an item's %s on Return, not on the one that takes an input method's word", async (_, field, change) => {
  named("Label Page").click();
  const edits = typeWord($(`.lib-editor [aria-label="${field}"]`) as HTMLInputElement, "東京");
  await settle();
  expect(edits()).toEqual([expect.objectContaining(change)]);
});

it("renames a label on Return, not on the one that takes an input method's word", async () => {
  named("Labels").click();
  named("Rename the label Q1").click();
  typeWord(named("New name for the label Q1") as HTMLInputElement, "東京");
  await settle();
  expect(labelsOn("b")).toEqual(["Image", "Launch", "東京"]);
});

it("closes the list of labels on Escape, not on the one an input method's word takes", () => {
  named("Labels").click();
  const search = named("Find a label");
  search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true }));
  expect(search.isConnected).toBe(true);
  search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(search.isConnected).toBe(false);
});
