import { describe, expect, it } from "vitest";
import { autoLabels, labelCounts, labelsOf, relabelled, typedLabels, withLabels,  cardItems, clock, focusAfterRemove, isMemorySource, isMemoryText, isMemoryTextFile, KEEP_REMOVED_MS, kindWord, libraryRights, mayChange, loadsContent, localThumbnailKind, matching, MAX_BYTES, MEMORY_MAX_CHARS, previewOf, readDensity, setAside, sizeLabel, soundType, undoable, webAddress, type LibraryItem, replyTitle, canSaveEdit, readAnswers, withLocalChanges, threadOf } from "./libraryLogic";

const item = (over: Partial<LibraryItem>): LibraryItem => ({ id: "1", kind: "file", title: "", mime: "", size: 10, excerpt: "", added_by: "AD", added_at: 0, ...over });

describe("Library memory sources", () => {
  it("uses the saved file type and requires a bounded, nonempty file", () => {
    expect(isMemorySource(item({ kind: "text", file: "1.txt" }))).toBe(true);
    expect(isMemorySource(item({ file: "1.md", title: "Renamed document" }))).toBe(true);
    expect(isMemorySource(item({ file: "1.png", title: "Renamed document.md" }))).toBe(false);
    expect(isMemorySource(item({ kind: "audio", file: "1.txt" }))).toBe(false);
    expect(isMemorySource(item({ kind: "url", title: "a.txt" }))).toBe(false);
    expect(isMemorySource(item({ kind: "text", file: "1.txt", size: 0 }))).toBe(false);
    expect(isMemoryTextFile("notes.TXT", MEMORY_MAX_CHARS * 4)).toBe(true);
    expect(isMemoryTextFile("notes.txt", MEMORY_MAX_CHARS * 4 + 1)).toBe(false);
  });

  it("recognizes a saved PDF by filename within the Library's file limit", () => {
    expect(isMemorySource(item({ file: "1.PDF", title: "Renamed document", size: MAX_BYTES }))).toBe(true);
    expect(isMemorySource(item({ file: "1.pdf", size: MAX_BYTES + 1 }))).toBe(false);
    expect(isMemorySource(item({ file: "1.pdf", size: 0 }))).toBe(false);
    expect(isMemorySource(item({ file: "1.png", title: "Renamed document.pdf", mime: "application/pdf" }))).toBe(false);
  });

  it("limits Unicode characters and allows only plain, nonblank text", () => {
    const full = "🌿".repeat(MEMORY_MAX_CHARS);
    expect(isMemoryText(full)).toBe(true);
    expect(isMemoryText(` ${full}`)).toBe(false);
    expect(isMemoryText("line\r\n\tnext line")).toBe(true);
    expect(isMemoryText(" \r\n\t")).toBe(false);
    expect(isMemoryText("one\0two")).toBe(false);
    expect(isMemoryText("one\u0080two")).toBe(false);
  });
});

describe("library logic", () => {
  it("keeps every removal within the day for Undo, in order, and drops older ones", () => {
    const a = { item: item({ id: "a" }), at: 1_000 };
    const b = { item: item({ id: "b" }), at: 5_000 };
    expect(undoable([a, b], 6_000)).toEqual([a, b]);
    // The file of `a` is gone after a day: Undo skips to the ones still kept.
    expect(undoable([a, b], a.at + KEEP_REMOVED_MS)).toEqual([b]);
    expect(undoable([a, b], b.at + KEEP_REMOVED_MS)).toEqual([]);
  });

  it("puts a removal that failed to come back behind the others, so Undo reaches them", () => {
    const a = { item: item({ id: "a" }), at: 1 };
    const b = { item: item({ id: "b" }), at: 2 };
    const c = { item: item({ id: "c" }), at: 3 };
    expect(setAside([a, b, c], "c").map((r) => r.item.id)).toEqual(["c", "a", "b"]);
    expect(setAside([a, b], "x")).toEqual([a, b]);
  });

  it("keeps a saved view and falls back to Normal", () => {
    expect(readDensity("expanded")).toBe("expanded");
    expect(readDensity("huge")).toBe("normal");
    expect(readDensity(null)).toBe("normal");
  });

  it("searches titles, text and addresses for every word", () => {
    const items = [item({ id: "a", title: "Launch plan" }), item({ id: "b", kind: "text", excerpt: "the launch is Tuesday" }), item({ id: "c", kind: "url", url: "https://yoke.is/plan", excerpt: "https://yoke.is/plan" })];
    expect(matching(items, "", () => "").map((i) => i.id)).toEqual(["a", "b", "c"]);
    expect(matching(items, "LAUNCH", () => "").map((i) => i.id)).toEqual(["a", "b"]);
    expect(matching(items, "plan yoke", () => "").map((i) => i.id)).toEqual(["c"]);
  });

  it("previews each kind by what it holds", () => {
    expect(previewOf(item({ mime: "image/png" }))).toBe("image");
    expect(previewOf(item({ kind: "audio", mime: "audio/webm" }))).toBe("audio");
    expect(previewOf(item({ mime: "application/pdf" }))).toBe("pdf");
    expect(previewOf(item({ mime: "text/markdown" }))).toBe("text");
    expect(previewOf(item({ kind: "url" }))).toBe("link");
    expect(previewOf(item({ mime: "application/zip" }))).toBe("none");
    // Only listed raster types are drawn; an SVG is shown as a file.
    expect(previewOf(item({ mime: "image/svg+xml" }))).toBe("none");
  });

  it("knows a recording by its media type, or by its name when it has none", () => {
    expect(soundType({ name: "Call", type: "audio/x-m4a" })).toBe("audio/x-m4a");
    expect(soundType({ name: "Call.M4A", type: "" })).toBe("audio/mp4");
    expect(soundType({ name: "Call.mp3", type: "" })).toBe("audio/mpeg");
    expect(soundType({ name: "Call.mp3", type: "text/plain" })).toBeNull();
    expect(soundType({ name: "mp3", type: "" })).toBeNull();
    expect(soundType({ name: "Notes.pdf", type: "application/pdf" })).toBeNull();
  });

  it("uses the saved MIME first when deciding which files get a local thumbnail", () => {
    expect(localThumbnailKind(item({ file: "1.bin", mime: "image/heic" }))).toBe("image");
    expect(localThumbnailKind(item({ file: "1.PNG", mime: "text/plain" }))).toBeNull();
    expect(localThumbnailKind(item({ file: "1.PDF", mime: "application/octet-stream" }))).toBe("pdf");
    expect(localThumbnailKind(item({ file: "1.svg", mime: "image/svg+xml" }))).toBeNull();
  });

  it("reads content only when the preview needs more than the list has", () => {
    expect(loadsContent(item({ kind: "text", mime: "text/plain", excerpt: "short", size: 5 }))).toBe(false);
    expect(loadsContent(item({ kind: "text", mime: "text/plain", excerpt: "long…", size: 900 }))).toBe(true);
    expect(loadsContent(item({ kind: "url" }))).toBe(false);
    expect(loadsContent(item({ mime: "image/png" }))).toBe(true);
    // The local thumbnail path handles PDFs separately from full-content reads.
    expect(loadsContent(item({ mime: "application/pdf" }))).toBe(false);
  });

  it("turns what someone typed into a web address, or refuses it", () => {
    expect(webAddress("yoke.is/docs")).toBe("https://yoke.is/docs");
    expect(webAddress(" http://localhost:1420/x ")).toBe("http://localhost:1420/x");
    expect(webAddress("localhost:3000/app")).toBe("http://localhost:3000/app");
    expect(webAddress("127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(webAddress("mac-mini.local:3000")).toBe("http://mac-mini.local:3000");
    expect(webAddress("build.team.local:8080")).toBe("http://build.team.local:8080");
    expect(webAddress("172.20.0.5:8080")).toBe("http://172.20.0.5:8080");
    expect(webAddress("172.40.0.5:8080")).toBe("https://172.40.0.5:8080");
    expect(webAddress("user:1234")).toBeNull();
    expect(webAddress("10.0.0.1:80@evil.com")).toBeNull();
    expect(webAddress("https://me:pw@example.com")).toBeNull();
    expect(webAddress("example.com:8080")).toBe("https://example.com:8080");
    expect(webAddress("javascript:alert(1)")).toBeNull();
    expect(webAddress("file:///etc/passwd")).toBeNull();
    expect(webAddress("not a url")).toBeNull();
    expect(webAddress("plain")).toBeNull();
  });

  it("labels kinds, sizes and lengths", () => {
    expect(kindWord(item({ title: "notes.pdf" }))).toBe("PDF");
    expect(kindWord(item({ title: "notes" }))).toBe("File");
    expect(kindWord(item({ kind: "text" }))).toBe("Pasted text");
    expect(sizeLabel(512)).toBe("512 B");
    expect(sizeLabel(2048)).toBe("2 KB");
    expect(sizeLabel(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(clock(65_400)).toBe("1:05");
  });
});

describe("libraryRights", () => {
  it("lets the host and Owners do everything, Collaborators add, and Viewers only look", () => {
    const all = { add: true, edit: true, remove: true };
    const none = { add: false, edit: false, remove: false };
    expect(libraryRights("host", null)).toEqual(all);
    expect(libraryRights("guest", "owner")).toEqual(all);
    expect(libraryRights("guest", "collaborator")).toEqual({ ...none, add: true });
    // A Team lead changes item by item (mayChange), not every item.
    expect(libraryRights("guest", "lead")).toEqual({ ...none, add: true });
    expect(libraryRights("guest", "viewer")).toEqual(none);
    // A role this app doesn't know is the least: look only.
    expect(libraryRights("guest", "admin")).toEqual(none);
    expect(libraryRights("guest", undefined)).toEqual(none);
  });
});

describe("mayChange", () => {
  it("lets a Team lead change only the items the host marked, and Owners every item", () => {
    const marked = { lead_edit: true };
    const unmarked = {};
    expect(mayChange("guest", "lead", marked)).toBe(true);
    expect(mayChange("guest", "lead", unmarked)).toBe(false);
    expect(mayChange("guest", "lead", { lead_edit: false })).toBe(false);
    expect(mayChange("guest", "owner", unmarked)).toBe(true);
    expect(mayChange("host", null, unmarked)).toBe(true);
    // The mark is for a Team lead: it gives nobody else a change.
    expect(mayChange("guest", "collaborator", marked)).toBe(false);
    expect(mayChange("guest", "viewer", marked)).toBe(false);
  });
});

describe("focusAfterRemove", () => {
  it("moves to the next item, or the one before for the last", () => {
    expect(focusAfterRemove(["a", "b", "c"], "a")).toBe("b");
    expect(focusAfterRemove(["a", "b", "c"], "b")).toBe("c");
    expect(focusAfterRemove(["a", "b", "c"], "c")).toBe("b");
  });
  it("has nowhere to go when the item was the only one, or wasn't shown", () => {
    expect(focusAfterRemove(["a"], "a")).toBeNull();
    expect(focusAfterRemove(["a", "b"], "z")).toBeNull();
  });
});

describe("replyTitle", () => {
  it("takes the first line of words without Markdown marks, cut at 80", () => {
    expect(replyTitle("\n## The **plan**\n\nmore")).toBe("The plan");
    expect(replyTitle("> - 1. `fix` it")).toBe("fix it");
    expect(replyTitle("x".repeat(90))).toBe(`${"x".repeat(79)}…`);
    expect(replyTitle("  \n ")).toBe("Agent reply");
    expect(replyTitle("```ts\nconst a = 1;\n```")).toBe("const a = 1;");
    expect(replyTitle("---\nFixed my_file_name.ts")).toBe("Fixed my_file_name.ts");
    expect(replyTitle("***Important:*** do *this* first")).toBe("Important: do this first");
    expect(replyTitle("Updated src/*.ts and 2 * 3")).toBe("Updated src/*.ts and 2 * 3");
    expect(replyTitle("* * *\nA")).toBe("A");
    expect(replyTitle("___ \nB")).toBe("B");
    expect(replyTitle("---foo")).toBe("---foo");
    expect(replyTitle(`${"x".repeat(78)}😀😀😀`)).toBe(`${"x".repeat(78)}😀…`);
  });
});

describe("the item editor", () => {
  it("offers Save on a text item only once its words are read, never while saving", () => {
    expect(canSaveEdit({ id: "a", saving: false })).toBe(true);
    expect(canSaveEdit({ id: "a", saving: true })).toBe(false);
    expect(canSaveEdit({ id: "a", read: 1, words: "loading", saving: false })).toBe(false);
    expect(canSaveEdit({ id: "a", read: 1, words: { failed: "gone" }, saving: false })).toBe(false);
    expect(canSaveEdit({ id: "a", read: 1, words: { saved: "" }, saving: false })).toBe(true);
    expect(canSaveEdit({ id: "a", read: 1, words: { saved: "hi" }, saving: true })).toBe(false);
  });

  it("takes a read's answer only for the editor still waiting on it", () => {
    const open = { id: "a", read: 2, words: "loading" as const, saving: false };
    expect(readAnswers(open, "a", 2)).toBe(true);
    // A read from an editor since closed and reopened (out of order), or for another item.
    expect(readAnswers(open, "a", 1)).toBe(false);
    expect(readAnswers(open, "b", 2)).toBe(false);
    expect(readAnswers(undefined, "a", 2)).toBe(false);
    // Already answered, whether the words came or the read failed.
    expect(readAnswers({ ...open, words: { saved: "x" } }, "a", 2)).toBe(false);
    expect(readAnswers({ ...open, words: { failed: "x" } }, "a", 2)).toBe(false);
  });
});

describe("a list read that started before local changes", () => {
  const named = (id: string, title = id) => item({ id, title });
  it("keeps adds, edits and removals confirmed after the read started, and drops older ones", () => {
    const list = [named("a"), named("b"), named("t", "teammate's")];
    const changes = [
      { turn: 1, put: named("old") },
      { turn: 2, put: named("n") },
      { turn: 2, put: named("a", "renamed") },
      { turn: 3, gone: "b" },
    ];
    const { items, pending } = withLocalChanges(list, changes, 2);
    expect(items.map((i) => `${i.id}:${i.title}`)).toEqual(["n:n", "a:renamed", "t:teammate's"]);
    expect(pending).toEqual(changes.slice(1));
  });
});

describe("items on a card", () => {
  const at = (id: string, added_at: number, card?: string) => ({ id, kind: "file" as const, title: id, mime: "", size: 1, excerpt: "", added_by: "AD", added_at, ...(card ? { card } : {}) });
  it("lists a card's own items, newest first, and search finds them by the card", () => {
    const items = [at("a", 1, "yoke-e1"), at("b", 3, "yoke-e1"), at("c", 2, "yoke-t2"), at("d", 4)];
    expect(cardItems(items, "yoke-e1").map((i) => i.id)).toEqual(["b", "a"]);
    expect(cardItems(items, "yoke-e9")).toEqual([]);
    expect(matching(items, "yoke-t2", () => "").map((i) => i.id)).toEqual(["c"]);
    // As its pill names it, too, and only by its own kind.
    const name = (id: string) => (id === "yoke-e1" ? "epic-e1" : "task-t2");
    expect(matching(items, "task-t2", name).map((i) => i.id)).toEqual(["c"]);
    expect(matching(items, "epic-e1", name).map((i) => i.id)).toEqual(["a", "b"]);
    expect(matching(items, "epic", name).map((i) => i.id)).toEqual(["a", "b"]);
  });
});

describe("labels", () => {
  const it_ = (id: string, more: Partial<LibraryItem> = {}): LibraryItem => ({ id, kind: "file", title: id, mime: "", size: 1, excerpt: "", added_by: "AD", added_at: 1, ...more });
  const png = { mime: "image/png", file: "a.png" };
  const list = [
    it_("a", { ...png, sketch: true, labels: ["Launch"] }),
    it_("b", { ...png, labels: ["launch", "image"] }),
    it_("c", { mime: "text/html", file: "c.html" }),
    it_("d", { kind: "text", mime: "text/plain", labels: ["Q1"] }),
  ];

  it("gives sketches, images and HTML files their own label", () => {
    expect(list.map(autoLabels)).toEqual([["Sketch", "Image"], ["Image"], ["HTML"], []]);
    // One with no media type, and a sketch sent before sketches were marked.
    expect(autoLabels(it_("e", { file: "e.HTM", mime: "application/octet-stream" }))).toEqual(["HTML"]);
    expect(autoLabels(it_("f", { ...png, title: "Sketch" }))).toEqual(["Sketch", "Image"]);
    expect(autoLabels(it_("g", { kind: "text", mime: "text/plain", title: "Sketch" }))).toEqual([]);
  });

  it("says a kept draft is a Draft until it is attached, and finds both", () => {
    const drawn = { ...png, sketch: true };
    const kept = [it_("draft", { ...drawn, draft: true }), it_("sent", { ...drawn, draft: true, attached: true }), it_("file", { attached: true }), it_("plain", drawn)];
    expect(kept.map(autoLabels)).toEqual([["Sketch", "Image", "Draft"], ["Sketch", "Image", "Attached"], ["Attached"], ["Sketch", "Image"]]);
    expect(withLabels(kept, ["draft"]).map((i) => i.id)).toEqual(["draft"]);
    expect(withLabels(kept, ["attached"]).map((i) => i.id)).toEqual(["sent", "file"]);
  });

  it("counts one label however it is spelled, Yoke's own first", () => {
    expect(labelCounts(list).map((l) => [l.name, l.count, l.given.map((i) => i.id).join("")])).toEqual([["HTML", 1, ""], ["Image", 2, "b"], ["Sketch", 1, ""], ["Launch", 2, "ab"], ["Q1", 1, "d"]]);
    expect(labelsOf(list[1])).toEqual(["Image", "launch"]);
  });

  it("narrows to the items with every label, and search finds a label", () => {
    const ids = (l: LibraryItem[]) => l.map((i) => i.id).join("");
    expect([ids(withLabels(list, [])), ids(withLabels(list, ["LAUNCH"])), ids(withLabels(list, ["Launch", "Sketch"])), ids(withLabels(list, ["Launch", "Q1"]))]).toEqual(["abcd", "ab", "a", ""]);
    expect(ids(matching(list, "sketch", (c) => c))).toBe("a");
  });

  it("reads typed labels, and renames one without making two", () => {
    expect(typedLabels(" launch, , New one,new ONE", ["Launch"])).toEqual(["Launch", "New one"]);
    expect(relabelled(["Launch", "Q1"], "launch", "Release")).toEqual(["Release", "Q1"]);
    expect(relabelled(["Launch", "Q1"], "Launch", "q1")).toEqual(["q1"]);
    expect(relabelled(["Launch", "Q1"], "Launch", null)).toEqual(["Q1"]);
  });
});

describe("a thread of notes", () => {
  const item = (id: string, added_at: number, follows?: string): LibraryItem =>
    ({ id, kind: "text", title: id, mime: "text/plain", size: 1, excerpt: "", added_by: "AD", added_at, ...(follows ? { follows } : {}) });
  const moment = item("moment", 1);
  const second = item("second", 3, "moment");
  const first = item("first", 2, "moment");
  const reply = item("reply", 4, "first");

  it("links a note to what it follows up, and lists what follows it, oldest first", () => {
    const all = [reply, second, first, moment];
    expect(threadOf(all, moment)).toEqual({ later: [first, second] });
    expect(threadOf(all, first)).toEqual({ earlier: moment, later: [reply] });
    expect(threadOf(all, reply)).toEqual({ earlier: first, later: [] });
  });

  it("says when the earlier item is gone, and nothing for an item that follows none", () => {
    expect(threadOf([first], first)).toEqual({ earlier: null, later: [] });
    expect(threadOf([moment], moment)).toEqual({ later: [] });
  });
});
