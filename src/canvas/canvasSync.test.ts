import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Assembler, BATCH_MS, CANVAS_TOO_BIG, CHANGE_TOO_BIG, CHECK_MS, FILE_UNREADABLE, CanvasRoom, NotOnTask, REOPEN_MAX_MS, SYNCING_MS, sha256, SharedCanvas as Shared, MAX_BYTES, merge, PART_CHARS, SHARED_MAX, split, TOO_BIG, TOO_BIG_GUEST, type El, type Incoming, type Part, type SharedCanvas } from "./canvasSync";

const el = (id: string, version: number, extra: Record<string, unknown> = {}): El => ({ id, version, versionNonce: 1, type: "rectangle", x: 0, y: 0, width: 10, height: 10, ...extra });

/** A host and guests joined by an in-memory relay: the host's parts reach every guest, a guest's reach the host. */
/** A file's stamp in these tests: the text itself, which resolves without waiting on a thread as a real digest does. */
const same = async (t: string) => t;

function room(file: string | null = null, stampOf: (text: string) => Promise<string> = same) {
  const loads: string[] = [];
  const saves: { bead: string; text: string }[] = [];
  const problems: string[] = [];
  /** Why the host's reads of the file fail just now. */
  const reads: { fail: Error | null } = { fail: null };
  const guests: CanvasRoom[] = [];
  const online = new Set<CanvasRoom>();
  const hostSent: ((parts: Part[]) => void)[] = [];
  const host = new CanvasRoom(
    { send: async (parts) => (hostSent.forEach((f) => f(parts)), void queueMicrotask(() => guests.filter((g) => online.has(g)).forEach((g) => void g.receive(structuredClone(parts))))) },
    "host",
    async (bead) => {
      loads.push(bead);
      if (reads.fail) throw reads.fail;
      return file;
    },
    // The room's save is the file on disk from then on.
    async (bead, text) => void (saves.push({ bead, text }), (file = text)),
    (m) => problems.push(m),
    true,
    async () => [],
    async () => (file === null ? null : stampOf(file)),
    same,
  );
  const join = (name: string, hostOnline = true, role?: Incoming["role"]) => {
    const g: CanvasRoom = new CanvasRoom(
      {
        send: async (parts: Part[]) => {
          if (!online.has(g)) throw new Error("not connected");
          queueMicrotask(() => void host.receive(parts.map((p): Incoming => ({ ...structuredClone(p), from: name, ...(role && { role }) }))));
        },
      },
      "guest",
      async () => {
        throw new Error("a guest never reads a canvas file");
      },
      async () => {
        throw new Error("a guest never writes a canvas file");
      },
      (m) => problems.push(m),
      hostOnline,
    );
    guests.push(g);
    online.add(g);
    return g;
  };
  /** Someone edits the file outside Yoke (a text editor, git pull). */
  const writeFile = (text: string | null) => void (file = text);
  return { host, join, reads, loads, saves, problems, online, writeFile, onHostSend: (f: (parts: Part[]) => void) => void hostSent.push(f) };
}

/** A view of a canvas, as the editor keeps one: it draws others' edits and writes back its own winners. */
function view(c: SharedCanvas) {
  let shown: El[] = [...c.elements.values()];
  c.onRemote((els) => {
    const m = merge(shown, els);
    shown = m.elements;
    if (m.writeBack.length) c.edit(m.writeBack, {});
  });
  return {
    draw(e: El) {
      shown = [...shown.filter((x) => x.id !== e.id), e];
      c.edit([e], {});
    },
    get: (id: string) => shown.find((e) => e.id === id),
  };
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(BATCH_MS);
};

describe("live canvas", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("converges after concurrent edits to the same and to different elements", async () => {
    const r = room();
    const [a, b] = [r.join("m1"), r.join("m2")];
    const [ca, cb] = [await a.open("yoke-1"), await b.open("yoke-1")];
    await settle();
    const [va, vb] = [view(ca), view(cb)];
    // At once: both move each of two rectangles (one each way, so whichever
    // peer Yjs prefers, one of them holds the lower version), and each draws its own.
    va.draw(el("box", 3, { x: 10 }));
    vb.draw(el("box", 5, { x: 99 }));
    va.draw(el("box2", 5, { x: 50 }));
    vb.draw(el("box2", 3, { x: 0 }));
    va.draw(el("a-only", 1));
    vb.draw(el("b-only", 1));
    await settle();
    for (const v of [va, vb]) {
      expect(v.get("box")).toMatchObject({ version: 5, x: 99 });
      expect(v.get("box2")).toMatchObject({ version: 5, x: 50 });
      expect(v.get("a-only")).toBeTruthy();
      expect(v.get("b-only")).toBeTruthy();
    }
    const host = await r.host.open("yoke-1");
    expect(host.elements.get("box")).toMatchObject({ version: 5 });
    expect(host.elements.get("box2")).toMatchObject({ version: 5 });
    expect([...host.elements.keys()].sort()).toEqual([...ca.elements.keys()].sort());
  });

  it("puts back what a Collaborator deletes, for everyone, and keeps what they add; an Owner's delete stays", async () => {
    const r = room();
    const [collab, owner] = [r.join("m1", true, "collaborator"), r.join("m2", true, "owner")];
    const [cc, co] = [await collab.open("yoke-1"), await owner.open("yoke-1")];
    await settle();
    const [vc, vo] = [view(cc), view(co)];
    vo.draw(el("keep", 1));
    vo.draw(el("gone", 1));
    vo.draw(el("dropped", 1));
    await settle();
    vc.draw(el("keep", 2, { isDeleted: true }));
    vc.draw(el("mine", 1));
    // Deleting the key outright, as a hostile client could, is put back too.
    cc.doc.transact(() => cc.elements.delete("dropped"));
    await settle();
    const host = await r.host.open("yoke-1");
    for (const c of [host, cc, co]) {
      expect(c.elements.get("keep")).toMatchObject({ isDeleted: false, version: 3 });
      expect(c.elements.get("dropped")).toMatchObject({ isDeleted: false });
      expect(c.elements.get("mine")).toMatchObject({ version: 1 });
    }
    expect(vc.get("keep")).toMatchObject({ isDeleted: false });
    vo.draw(el("gone", 2, { isDeleted: true }));
    await settle();
    for (const c of [host, cc, co]) expect(c.elements.get("gone")).toMatchObject({ isDeleted: true });
  });

  it("treats a part that names no role as a Collaborator's: its delete is put back", async () => {
    const r = room();
    const [anon, owner] = [r.join("m1"), r.join("m2", true, "owner")];
    const [ca, co] = [await anon.open("yoke-1"), await owner.open("yoke-1")];
    await settle();
    view(co).draw(el("keep", 1));
    await settle();
    view(ca).draw(el("keep", 2, { isDeleted: true }));
    await settle();
    const host = await r.host.open("yoke-1");
    for (const c of [host, ca, co]) expect(c.elements.get("keep")).toMatchObject({ isDeleted: false });
  });

  it("refuses a Collaborator's delete of something the host doesn't hold yet, so a later update can't land it", async () => {
    const owner = new Y.Doc();
    const els = owner.getMap<El>("elements");
    els.set("a", el("a", 1));
    const first = Y.encodeStateAsUpdate(owner);
    const before = Y.encodeStateVector(owner);
    els.set("b", el("b", 1));
    const later = Y.encodeStateAsUpdate(owner, before);
    // A doc that has seen `later` deletes b; the host has only `first`.
    const spy = new Y.Doc();
    Y.applyUpdate(spy, Y.encodeStateAsUpdate(owner));
    const sv = Y.encodeStateVector(spy);
    spy.getMap<El>("elements").delete("b");
    const sneaky = Y.encodeStateAsUpdate(spy, sv);
    const host = new Shared();
    Y.applyUpdate(host.doc, first);
    expect(() => host.applyKeeping(sneaky, "remote")).toThrow(/refused/);
    Y.applyUpdate(host.doc, later);
    expect(host.elements.get("b")).toMatchObject({ id: "b" });
    // Once the host holds b, the same delete is taken in and put back.
    host.applyKeeping(sneaky, "remote");
    expect(host.elements.get("b")).toMatchObject({ isDeleted: false, version: 2 });
  });

  it("doesn't count a struct past a gap as held when checking a delete", () => {
    const owner = new Y.Doc();
    const els = owner.getMap<El>("elements");
    els.set("a", el("a", 1));
    const first = Y.encodeStateAsUpdate(owner);
    els.set("b", el("b", 1));
    const sv2 = Y.encodeStateVector(owner);
    els.set("c", el("c", 1));
    const host = new Shared();
    Y.applyUpdate(host.doc, first);
    // c alone (b is missing before it) plus a delete of b: both would wait in Yjs.
    const spy = new Y.Doc();
    Y.applyUpdate(spy, Y.encodeStateAsUpdate(owner));
    const sv3 = Y.encodeStateVector(spy);
    spy.getMap<El>("elements").delete("b");
    const sneaky = Y.mergeUpdates([Y.encodeStateAsUpdate(owner, sv2), Y.encodeStateAsUpdate(spy, sv3)]);
    expect(() => host.applyKeeping(sneaky, "remote")).toThrow(/refused/);
  });

  it("keeps the newer of two edits to one element made apart, whichever Yjs would, for every role", () => {
    for (const take of ["apply", "applyKeeping"] as const)
      for (const [mine, theirs] of [[1, 2], [2, 1]])
        for (const [held, came] of [[1, 5], [5, 1]]) {
          const host = new Shared(), guest = new Shared();
          [host.doc.clientID, guest.doc.clientID] = [mine, theirs];
          host.edit([el("box", held, { x: held })], {});
          guest.edit([el("box", came, { x: came })], {});
          host[take](Y.encodeStateAsUpdate(guest.doc), "remote");
          expect([take, mine, held, host.elements.get("box")]).toMatchObject([take, mine, held, { version: 5, x: 5 }]);
        }
  });

  it("puts back an image's data a Collaborator deletes", () => {
    const host = new Shared();
    host.edit([el("img", 1)], { f1: { id: "f1", dataURL: "data:image/png;base64,AA", mimeType: "image/png" } } as never);
    const guest = new Y.Doc();
    Y.applyUpdate(guest, Y.encodeStateAsUpdate(host.doc));
    const sv = Y.encodeStateVector(guest);
    guest.getMap("files").delete("f1");
    host.applyKeeping(Y.encodeStateAsUpdate(guest, sv), "remote");
    expect(host.files.get("f1")).toMatchObject({ id: "f1" });
  });

  it("an answer names no request whose id is too long to fit in its own, so the room still takes it", async () => {
    const r = room();
    const sent: Part[] = [];
    r.onHostSend((parts) => sent.push(...parts));
    const ask = (id: string): Incoming => ({ doc: "yoke-1", op: "sync1", id, part: 0, parts: 1, data: "AA==", from: "m1" });
    await r.host.receive([ask("a".repeat(16)), ask("b".repeat(40))]);
    const ids = sent.filter((p) => p.op === "sync2").map((p) => p.id);
    expect(ids[0]).toMatch(/^re-aaaaaaaaaaaaaaaa-[a-zA-Z0-9]{8}-1-1$/);
    expect(ids[1]).toMatch(/^[a-zA-Z0-9]{16}$/);
  });

  it("brings a late joiner up to date through sync1 and sync2", async () => {
    const r = room();
    const a = r.join("m1");
    view(await a.open("yoke-1")).draw(el("first", 1));
    await settle();
    const late = r.join("m2");
    const c = await late.open("yoke-1");
    await settle();
    expect(c.elements.get("first")).toMatchObject({ version: 1 });
  });

  it("only the host reads the file, once, and a guest writes none", async () => {
    const file = JSON.stringify({ type: "excalidraw", elements: [el("from-file", 2)], appState: { viewBackgroundColor: "#fafafa" }, files: {} });
    const r = room(file);
    const [a, b] = [r.join("m1"), r.join("m2")];
    const [ca, cb] = [await a.open("yoke-1"), await b.open("yoke-1")];
    await settle();
    expect(r.loads).toEqual(["yoke-1"]);
    expect(ca.elements.get("from-file")).toBeTruthy();
    expect(cb.elements.size).toBe(1);
    expect(r.problems).toEqual([]);
  });

  it("the host writes the file of a canvas no tab shows, keeping its background, and leaves a shown one to its tab", async () => {
    const r = room(JSON.stringify({ type: "excalidraw", elements: [], appState: { viewBackgroundColor: "#fafafa" }, files: {} }));
    const g = r.join("m1");
    const c = await g.open("yoke-1");
    await settle();
    view(c).draw(el("x", 1));
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.saves).toHaveLength(1);
    const saved = JSON.parse(r.saves[0].text);
    expect(saved).toMatchObject({ type: "excalidraw", appState: { viewBackgroundColor: "#fafafa" } });
    expect(saved.elements.map((e: El) => e.id)).toEqual(["x"]);

    r.host.show("yoke-1", true);
    view(c).draw(el("y", 1));
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.saves).toHaveLength(1);
  });

  it("holds a guest's edits while the host is away and syncs them when it's back", async () => {
    const r = room();
    const g = r.join("m1");
    const c = await g.open("yoke-1");
    await settle();
    g.setHostOnline(false);
    r.online.delete(g);
    view(c).draw(el("offline", 1));
    await settle();
    expect((await r.host.open("yoke-1")).elements.has("offline")).toBe(false);
    expect(r.problems).toEqual([]);
    r.online.add(g);
    g.setHostOnline(true);
    await settle();
    expect((await r.host.open("yoke-1")).elements.get("offline")).toMatchObject({ version: 1 });
  });

  it("writes only the last of a batch's steps, and sends it within the batch", async () => {
    const r = room();
    const [g, h] = [await r.join("m1").open("yoke-1"), await r.host.open("yoke-1")];
    await settle();
    const shape = el("a", 1);
    for (let n = 2; n <= 16; n++) g.edit([Object.assign(shape, { x: n, version: n })], {});
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    expect(h.elements.get("a")).toMatchObject({ x: 16, version: 16 });
    expect(Y.getState(g.doc.store, g.doc.clientID)).toBe(1);
  });

  it("drops a step that waits when someone else's newer change or delete comes first", async () => {
    const r = room();
    const [g, h] = [await r.join("m1").open("yoke-1"), await r.host.open("yoke-1")];
    await settle();
    h.edit([el("a", 5, { x: 9 }), el("b", 5, { isDeleted: true })], {});
    await vi.advanceTimersByTimeAsync(BATCH_MS - 50);
    g.edit([el("a", 3), el("b", 3)], {});
    await settle();
    for (const c of [g, h]) {
      expect(c.elements.get("a")).toMatchObject({ x: 9, version: 5 });
      expect(c.elements.get("b")).toMatchObject({ isDeleted: true, version: 5 });
    }
  });

  it("keeps what waits when the canvas is read or its tab closes, which has saved it", async () => {
    const r = room();
    const [g, h] = [await r.join("m1").open("yoke-1"), await r.host.open("yoke-1")];
    r.host.show("yoke-1", true);
    await settle();
    h.edit([el("a", 1)], {});
    expect(h.scene().elements).toHaveLength(1);
    h.edit([el("b", 1)], {});
    r.host.show("yoke-1", false);
    await settle();
    expect(g.elements.has("b")).toBe(true);
    expect(r.saves).toEqual([]);
  });

  it("a canvas opened while the host is away fills in once the host is back", async () => {
    const r = room(JSON.stringify({ type: "excalidraw", elements: [el("h", 1)], files: {} }));
    const g = r.join("m1", false);
    r.online.delete(g);
    const c = await g.open("yoke-1");
    await settle();
    expect(c.elements.size).toBe(0);
    r.online.add(g);
    g.setHostOnline(true);
    await settle();
    expect(c.elements.get("h")).toMatchObject({ version: 1 });
  });

  it("drops a part it can't read on its own, keeping the rest of the batch", async () => {
    const r = room();
    const g = r.join("m1");
    const c = await g.open("yoke-1");
    await settle();
    const other = new Shared();
    other.edit([el("good", 1)], {});
    const good = split("yoke-1", "update", Y.encodeStateAsUpdate(other.doc))!;
    const bad: Part = { doc: "yoke-1", op: "update", id: "bad", part: 0, parts: 1, data: "A" };
    const junk: Part = { doc: "yoke-1", op: "sync1", id: "junk", part: 0, parts: 1, data: "AAAA" };
    await r.host.receive([bad, junk, ...good].map((p) => ({ ...p, from: "m1" })));
    await settle();
    expect((await r.host.open("yoke-1")).elements.has("good")).toBe(true);
    expect(c.elements.has("good")).toBe(true);
  });

  it("ignores elements another peer stored malformed or under another id", async () => {
    const r = room();
    const g = r.join("m1");
    const c = await g.open("yoke-1");
    await settle();
    const drawn: El[] = [];
    c.onRemote((els) => drawn.push(...els));
    const evil = new Y.Doc();
    evil.transact(() => {
      const m = evil.getMap("elements");
      m.set("n", null);
      m.set("s", "text");
      m.set("x", { id: "x" });
      m.set("typeless", { id: "typeless", version: 1, versionNonce: 1, x: 0, y: 0, width: 1, height: 1 });
      m.set("nowhere", { ...el("nowhere", 1), x: "far" });
      m.set("forged", el("real", 99));
      m.set("ok", el("ok", 1));
    });
    Y.applyUpdate((await r.host.open("yoke-1")).doc, Y.encodeStateAsUpdate(evil), "remote");
    await settle();
    expect(drawn.map((e) => e.id)).toEqual(["ok"]);
    expect(c.scene().elements.map((e) => e.id)).toEqual(["ok"]);
    expect(c.empty()).toBe(false);
    expect(() => c.text()).not.toThrow();
  });

  it("logs a part it can't read once per canvas and sender, naming both", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const r = room();
    const bad = (id: string): Part => ({ doc: "yoke-1", op: "update", id, part: 0, parts: 1, data: "A" });
    await r.host.receive([bad("b1"), bad("b2")].map((p) => ({ ...p, from: "m7" })));
    await r.host.receive([{ ...bad("b3"), from: "m8" }]);
    expect(warn.mock.calls.map((c) => c[0])).toEqual([
      "yoke: a canvas part for yoke-1 from m7 couldn't be read and was dropped",
      "yoke: a canvas part for yoke-1 from m8 couldn't be read and was dropped",
    ]);
    warn.mockRestore();
  });

  it("hands the editor copies, so what it changes in place never touches the document", async () => {
    const r = room();
    const g = r.join("m1");
    const c = await g.open("yoke-1");
    await settle();
    let got: El[] = [];
    c.onRemote((els) => (got = els));
    (await r.host.open("yoke-1")).edit([el("z", 1, { index: "a0", groupIds: [] })], {});
    await settle();
    got[0].index = "zz";
    (got[0].groupIds as string[]).push("g9");
    expect(c.elements.get("z")).toMatchObject({ index: "a0", groupIds: [] });
  });

  it("sends what the editor changes in place, as it does a drag, from either side", async () => {
    const r = room();
    const [guest, host] = [await r.join("m1").open("yoke-1"), await r.host.open("yoke-1")];
    await settle();
    for (const [id, from, to] of [["g", guest, host], ["h", host, guest]] as const) {
      const shape = el(id, 1);
      from.edit([shape], {});
      await settle();
      expect(to.elements.get(id)).toMatchObject({ x: 0, version: 1 });
      Object.assign(shape, { x: 50, version: 2 });
      from.edit([shape], {});
      await settle();
      expect(to.elements.get(id)).toMatchObject({ x: 50, version: 2 });
    }
  });

  it("sends a late joiner a canvas over 1 MB in pieces, each under the cap", async () => {
    const r = room();
    const sizes: number[] = [];
    const a = r.join("m1");
    const ca = await a.open("yoke-1");
    await settle();
    // Several pasted images under the cap each, over it together.
    for (let i = 0; i < 3; i++) {
      ca.edit([], { [`f${i}`]: { id: `f${i}`, dataURL: "x".repeat(MAX_BYTES / 2) } });
      await settle();
    }
    // Each message's size, decoded, as its parts arrive.
    r.onHostSend((parts) => {
      const byId = new Map<string, number>();
      for (const p of parts) byId.set(p.id, (byId.get(p.id) ?? 0) + (p.data.length / 4) * 3);
      sizes.push(...byId.values());
    });
    const late = await r.join("m2").open("yoke-1");
    await settle();
    expect(r.problems).toEqual([]);
    expect([...late.files.keys()].sort()).toEqual(["f0", "f1", "f2"]);
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_BYTES);
  });

  it("says a whole canvas is too big when it is over what a room carries at once", async () => {
    const r = room();
    const ca = await r.host.open("yoke-1");
    for (let i = 0; i < Math.ceil(SHARED_MAX / (MAX_BYTES / 2)) + 1; i++) ca.edit([], { [`f${i}`]: { id: `f${i}`, dataURL: "x".repeat(MAX_BYTES / 2) } });
    await settle();
    // The host's own change was too big to send already.
    expect(r.problems).toEqual([CHANGE_TOO_BIG]);
    await r.join("m2").open("yoke-1");
    await settle();
    expect(r.problems).toEqual([CHANGE_TOO_BIG, CANVAS_TOO_BIG]);
  });

  it("sends a change over 1 MB in pieces: several images pasted at once", async () => {
    const r = room();
    const g = r.join("m1");
    const c = await g.open("yoke-1");
    await settle();
    c.edit([], { a: { id: "a", dataURL: "x".repeat(MAX_BYTES / 2) }, b: { id: "b", dataURL: "y".repeat(MAX_BYTES / 2) }, c: { id: "c", dataURL: "z".repeat(MAX_BYTES / 2) } });
    await settle();
    expect(r.problems).toEqual([]);
    expect([...(await r.host.open("yoke-1")).files.keys()].sort()).toEqual(["a", "b", "c"]);
  });

  const image = (id: string, version = 1, extra = {}) => el(id, version, { type: "image", fileId: id, ...extra });
  const file = (id: string, size: number) => ({ [id]: { id, dataURL: "x".repeat(size) } });

  it.each(["guest", "host"])("keeps an image over 1 MB to the window it came to (the %s's), saying so once, and shares what comes with and after it", async (who) => {
    const r = room();
    const g = await r.join("m1").open("yoke-1"), h = await r.host.open("yoke-1");
    const [from, to] = who === "host" ? [h, g] : [g, h];
    await settle();
    // As the editor pastes: each shape first, then the same one changed in place, with its file.
    const shapes = ["big", "small"].map((id) => image(id, 1, { fileId: null })), files = { ...file("big", MAX_BYTES), ...file("small", 9) };
    from.edit(shapes, {});
    await settle();
    for (const e of shapes) Object.assign(e, { version: 2, fileId: e.id });
    from.edit(shapes, files);
    await settle();
    expect([...to.elements.values()].map((e) => [e.fileId, to.files.has(e.id)])).toEqual([["big", false], ["small", true]]);
    from.edit([...shapes, el("after", 1)], files);
    await settle();
    expect(r.problems).toEqual([who === "guest" ? TOO_BIG_GUEST : TOO_BIG]);
    expect([[...to.elements.keys()].sort(), Object.keys(to.scene().files)]).toEqual([["after", "big", "small"], ["small"]]);
    expect(Object.keys(from.scene().files).sort()).toEqual(["big", "small"]);
  });

  it("shares the rest of a file that holds an image over 1 MB, or gets one outside Yoke, and tells the owner", async () => {
    const text = (id: string) => JSON.stringify({ elements: [image("big"), el(id, 1)], files: file("big", MAX_BYTES) });
    const r = room(text("a"));
    const g = await r.join("m1").open("yoke-1");
    await settle();
    expect([[...g.elements.keys()], r.problems]).toEqual([["big", "a"], [TOO_BIG]]);
    const h = new Shared();
    h.reload(text("b"));
    expect([[...h.files.keys()], Object.keys(h.scene().files)]).toEqual([[], ["big"]]);
  });

  it("lets a Collaborator undo and redo a paste over 1 MB, and still puts back the owner's own such image and any that was shared", async () => {
    const r = room();
    const c = await r.join("m1", true, "collaborator").open("yoke-1"), h = await r.host.open("yoke-1");
    h.edit([image("owners")], file("owners", MAX_BYTES));
    c.edit([image("big")], file("big", MAX_BYTES));
    await settle();
    for (const [version, isDeleted] of [[2, true], [3, false], [4, true]] as const) {
      c.edit([image("big", version, { isDeleted })], file("big", MAX_BYTES));
      await settle();
      expect(h.elements.get("big")).toMatchObject({ version, isDeleted });
    }
    h.edit([image("small")], file("small", 9));
    await settle();
    c.edit(["owners", "small"].map((id) => image(id, 2, { isDeleted: true })), {});
    await settle();
    for (const id of ["owners", "small"]) expect(c.elements.get(id)).toMatchObject({ isDeleted: false });
  });

  it("keeps an image that an Owner's copy holds only as deleted", () => {
    const image = { f: { id: "f", dataURL: "data:f" } };
    for (let i = 0; i < 12; i++) {
      const [host, owner] = [new Shared(), new Shared()];
      host.edit([], image);
      owner.edit([], image);
      // As an update leaves it whose newer entry waits for an edit that never came.
      owner.doc.transact(() => owner.files.delete("f"));
      host.apply(owner.answer(Y.encodeStateVector(host.doc)), "remote");
      expect(host.files.get("f")).toEqual(image.f);
    }
  });

  it.each(["apply", "applyKeeping"] as const)("keeps a shape marked deleted that a peer's copy holds only an older entry of, gone: %s", (take) => {
    for (let i = 0; i < 12; i++) {
      const [host, peer] = [new Shared(), new Shared()];
      host.edit([el("x", 3, { isDeleted: true })], {});
      peer.edit([el("x", 1)], {});
      peer.doc.transact(() => peer.elements.delete("x"));
      host[take](peer.answer(Y.encodeStateVector(host.doc)), "remote");
      expect(host.elements.get("x")).toMatchObject({ version: 3, isDeleted: true });
    }
  });

  it("keeps an image whose data never came when a Collaborator's copy lacks its entry", () => {
    const [host, peer] = [new Shared(), new Shared()];
    host.edit([image("big")], {});
    peer.apply(host.answer(Y.encodeStateVector(peer.doc)), "remote");
    peer.doc.transact(() => peer.elements.delete("big"));
    host.applyKeeping(peer.answer(Y.encodeStateVector(host.doc)), "remote");
    expect(host.elements.get("big")).toMatchObject({ isDeleted: false });
  });

  it("keeps the newer of an Owner's and the host's edits to one element, as the room takes it", async () => {
    // Yjs picks by random client ids: over twelve goes, the older one would win at least once.
    for (let i = 0; i < 12; i++) {
      const r = room();
      const g = r.join("m1", true, "owner");
      const [mine, theirs] = [await r.host.open("yoke-1"), await g.open("yoke-1")];
      mine.edit([el("box", 5, { x: 5 })], {});
      theirs.edit([el("box", 1, { x: 1 })], {});
      await settle();
      expect(mine.elements.get("box")).toMatchObject({ version: 5, x: 5 });
    }
  });
});

describe("a shared canvas's file edited outside Yoke", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const scene = (...elements: El[]) => JSON.stringify({ type: "excalidraw", elements, appState: { viewBackgroundColor: "#fff" }, files: {} });
  const ids = (c: SharedCanvas) => c.scene().elements.filter((e) => !e.isDeleted).map((e) => e.id).sort();

  it("is taken in while no tab shows it: the file wins, guests see it, and nothing is written back", async () => {
    const r = room(scene(el("a", 5), el("b", 5)));
    const g = await r.join("m1").open("yoke-1/c1");
    await settle();
    const host = await r.host.open("yoke-1/c1");
    // The guest has moved b on since: version 9.
    g.edit([el("b", 9, { x: 50 })], {});
    await settle();
    r.saves.length = 0;
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    // A git pull brings a file where a moved, b is gone, and c is new: with versions lower than the room's.
    r.writeFile(scene(el("a", 1, { x: 99 }), el("c", 1)));
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    await settle();
    expect(ids(host)).toEqual(["a", "c"]);
    expect(ids(g)).toEqual(["a", "c"]);
    expect(g.elements.get("a")).toMatchObject({ x: 99 });
    // Each beats what every editor holds, so no one's editor puts its own back.
    expect(g.elements.get("a")!.version).toBeGreaterThan(5);
    expect(g.elements.get("b")).toMatchObject({ isDeleted: true });
    expect(g.elements.get("b")!.version).toBeGreaterThan(9);
    expect(r.saves).toEqual([]);
    expect(r.problems).toEqual([]);
  });

  it("isn't taken in again when the file is unchanged, or when the room wrote it", async () => {
    const r = room(scene(el("a", 1)));
    const g = await r.join("m1").open("yoke-1/c1");
    await settle();
    const seen = vi.fn();
    g.onRemote(seen);
    for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(seen).not.toHaveBeenCalled();
    // The guest's edit: the room saves it, and a check after that save finds its own file.
    g.edit([el("a", 2, { x: 7 })], {});
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.saves).toHaveLength(1);
    const versions = () => (r.host as unknown as { docs: Map<string, { canvas: SharedCanvas }> }).docs.get("yoke-1/c1")!.canvas.elements.get("a")!.version;
    for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(versions()).toBe(2);
  });

  it("waits while a change the room hasn't written yet is pending, so it never undoes one", async () => {
    const r = room(scene(el("a", 1)));
    const g = await r.join("m1").open("yoke-1/c1");
    await settle();
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    // A guest moves a just as the next check comes, before the room's save.
    await vi.advanceTimersByTimeAsync(CHECK_MS - 300);
    r.writeFile(scene(el("a", 1, { x: 1 })));
    g.edit([el("a", 2, { x: 42 })], {});
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    await vi.advanceTimersByTimeAsync(400);
    await settle();
    expect(g.elements.get("a")).toMatchObject({ x: 42 });
  });

  it("is left to the tab that shows it, and checked again from what that tab saved once it closes", async () => {
    const r = room(scene(el("a", 1)));
    await r.join("m1").open("yoke-1/c1");
    await settle();
    const host = await r.host.open("yoke-1/c1");
    r.host.show("yoke-1/c1", true);
    // The tab saves its own scene; the file loses to the live document while it's open.
    r.writeFile(scene(el("a", 1), el("tab", 1)));
    await vi.advanceTimersByTimeAsync(CHECK_MS * 2);
    expect(ids(host)).toEqual(["a"]);
    r.host.show("yoke-1/c1", false);
    await vi.advanceTimersByTimeAsync(CHECK_MS * 2);
    expect(ids(host)).toEqual(["a"]);
    r.writeFile(scene(el("a", 1), el("later", 1)));
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    await settle();
    expect(ids(host)).toEqual(["a", "later"]);
  });

  it("says so once when the changed file can't be read, and keeps the room's copy", async () => {
    const r = room(scene(el("a", 1)));
    await r.join("m1").open("yoke-1/c1");
    await settle();
    const host = await r.host.open("yoke-1/c1");
    r.writeFile("{ not json");
    for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(ids(host)).toEqual(["a"]);
    expect(r.problems).toEqual([FILE_UNREADABLE("yoke-1")]);
  });

  it("takes in a changed file once, even when its bytes and the text read from it hash differently", async () => {
    // As when the bridge decodes bytes that aren't valid UTF-8.
    const r = room(scene(el("a", 1)), async (t) => "bytes:" + t);
    await r.join("m1").open("yoke-1/c1");
    await settle();
    await r.host.open("yoke-1/c1");
    r.writeFile("{ not json");
    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(r.problems).toEqual([FILE_UNREADABLE("yoke-1")]);
  });

  it("hashes a scene as canvas_stamp hashes its file", async () => {
    vi.useRealTimers();
    // canvas.rs's scene_sha test pins the same value.
    expect(await sha256("drawn")).toBe("8b6df8c11847ada8266bad5b8737f94c208c411a3ebe18e27aad31bfb7eb8767");
  });

  it("stops checking once the room closes", async () => {
    const r = room(scene(el("a", 1)));
    await r.join("m1").open("yoke-1/c1");
    await settle();
    const host = await r.host.open("yoke-1/c1");
    await settle();
    // Closing clears the check's interval, so no timer keeps the closed room alive.
    const running = vi.getTimerCount();
    r.host.close();
    expect(vi.getTimerCount()).toBe(running - 1);
    r.writeFile(scene(el("z", 1)));
    await vi.advanceTimersByTimeAsync(CHECK_MS * 2);
    expect(ids(host)).toEqual(["a"]);
  });
});

describe("a canvas the host couldn't read when a guest's message came", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const file = JSON.stringify({ type: "excalidraw", elements: [el("a", 1)], files: {} });
  const locked = new Error("database is locked");

  for (const role of ["collaborator", "viewer"] as const) it(`answers a ${role} who asked for it once it can be read, with no word from them`, async () => {
    const r = room(file);
    const ops: string[] = [];
    r.onHostSend((parts) => ops.push(...parts.map((p) => p.op)));
    r.reads.fail = locked;
    const guest = r.join("m1", true, role);
    const c = await guest.open("yoke-1");
    await vi.advanceTimersByTimeAsync(0);
    r.reads.fail = null;
    expect([r.loads.length, ops, c.elements.size]).toEqual([1, [], 0]);
    await vi.advanceTimersByTimeAsync(2 * CHECK_MS);
    expect(ops).toContain("sync2");
    expect([...c.elements.keys()]).toEqual(["a"]);
    r.host.close();
  });

  it("asks for an edit it dropped and saves it", async () => {
    const r = room(file);
    const guest = r.join("m1", true, "collaborator");
    r.online.delete(guest);
    const c = await guest.open("yoke-1");
    r.online.add(guest);
    r.reads.fail = locked;
    c.edit([el("b", 1)], {});
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    expect(r.host.lost.has("yoke-1")).toBe(true);
    r.reads.fail = null;
    await vi.advanceTimersByTimeAsync(2 * CHECK_MS + SYNCING_MS);
    expect([...c.elements.keys()].sort()).toEqual(["a", "b"]);
    expect(r.saves.at(-1)?.text).toContain('"id":"b"');
    expect(r.host.lost.has("yoke-1")).toBe(false);
    r.host.close();
  });

  it("tries less and less often while reads keep failing, and not once the room closes", async () => {
    const r = room(file);
    r.reads.fail = locked;
    const c = await r.join("m1").open("yoke-1");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(r.loads.length).toBeGreaterThan(8);
    expect(r.loads.length).toBeLessThan(16);
    r.reads.fail = null;
    await vi.advanceTimersByTimeAsync(REOPEN_MAX_MS + CHECK_MS);
    expect([...c.elements.keys()]).toEqual(["a"]);

    r.reads.fail = locked;
    await r.join("m2").open("yoke-2");
    await vi.advanceTimersByTimeAsync(0);
    r.host.close();
    const tried = r.loads.length;
    await vi.advanceTimersByTimeAsync(2 * REOPEN_MAX_MS);
    expect(r.loads.length).toBe(tried);
  });

  it("forgets one that still isn't on its task a moment later", async () => {
    const r = room(file);
    r.reads.fail = new NotOnTask("that canvas isn't added to its task");
    const guest = r.join("m1", true, "collaborator");
    const c = await guest.open("yoke-1");
    c.edit([el("b", 1)], {});
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    expect([r.host.unsynced.has("yoke-1"), r.host.lost.has("yoke-1")]).toEqual([true, true]);
    await vi.advanceTimersByTimeAsync(2 * CHECK_MS);
    expect([r.host.unsynced.has("yoke-1"), r.host.lost.has("yoke-1")]).toEqual([false, false]);
    const tried = r.loads.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(r.loads.length).toBe(tried);
    r.host.close();
  });
});

describe("parts", () => {
  it("split a message into frame-sized parts and put it back together", () => {
    const data = new Uint8Array(300_000).map((_, i) => i % 251);
    const parts = split("yoke-1", "update", data)!;
    expect(parts.length).toBe(Math.ceil(Math.ceil(data.length / 3) * 4 / PART_CHARS));
    expect(parts.every((p) => p.data.length <= PART_CHARS && p.parts === parts.length)).toBe(true);
    const a = new Assembler();
    const got = parts.map((p) => a.add(p, "m1"));
    expect(got.slice(0, -1).every((m) => m === null)).toBe(true);
    expect(got.at(-1)!.data).toEqual(data);
    expect(split("yoke-1", "update", new Uint8Array(MAX_BYTES + 1))).toBeNull();
  });

  it("start a message over when its first part comes again", () => {
    const data = new Uint8Array(300_000).map((_, i) => i % 5);
    const parts = split("yoke-1", "update", data)!;
    const a = new Assembler();
    a.add(parts[0], "m1");
    a.add(parts[1], "m1");
    // A reconnect replays the message from the start.
    expect(a.add(parts[0], "m1")).toBeNull();
    expect(a.add(parts[1], "m1")).toBeNull();
    expect(a.add(parts[2], "m1")!.data).toEqual(data);
  });

  it("drop a message whose part went missing, and take it whole when it comes again", () => {
    const data = new Uint8Array(300_000).map((_, i) => i % 7);
    const parts = split("yoke-1", "update", data)!;
    expect(parts).toHaveLength(3);
    const a = new Assembler();
    expect(a.add(parts[0], "m1")).toBeNull();
    expect(a.add(parts[2], "m1")).toBeNull();
    expect(a.add(parts[0], "m1")).toBeNull();
    expect(a.add(parts[1], "m1")).toBeNull();
    expect(a.add(parts[2], "m1")!.data).toEqual(data);
  });
});

describe("merge", () => {
  it("takes what wins and sends back the view's own winners", () => {
    const view = [el("a", 2), el("b", 7)];
    const m = merge(view, [el("a", 3), el("b", 4), el("c", 1)]);
    expect(m.elements.map((e) => [e.id, e.version])).toEqual([["a", 3], ["b", 7], ["c", 1]]);
    expect(m.writeBack.map((e) => e.id)).toEqual(["b"]);
    // On a tie the lower nonce wins, as in Excalidraw.
    expect(merge([{ ...el("a", 2), versionNonce: 9 }], [{ ...el("a", 2), versionNonce: 3 }]).elements[0].versionNonce).toBe(3);
  });
});

describe("flushing a canvas now", () => {
  it("sends waiting edits at once, waits for a batch already on its way, and refuses while the host is away", async () => {
    const sent: Part[][] = [];
    let land: () => void = () => {};
    const g = new CanvasRoom({ send: (parts) => (sent.push(parts), new Promise<void>((r) => (land = r))) }, "guest");
    const c = await g.open("b-1/c1");
    sent.length = 0;
    c.edit([el("a", 1)], {});
    let done = false;
    const flushed = g.flushNow("b-1/c1").then(() => (done = true));
    await Promise.resolve();
    expect(sent.map((p) => p[0].op)).toEqual(["update"]);
    expect(done).toBe(false);
    land();
    await flushed;
    g.setHostOnline(false);
    c.edit([el("b", 1)], {});
    await expect(g.flushNow("b-1/c1")).rejects.toThrow("Yoke can't reach the owner");
  });

  it("waits for a batch the timer already sent, and a failed one doesn't fail the next flush", async () => {
    vi.useFakeTimers();
    try {
      const lands: (() => void)[] = [];
      let fail = false;
      const g = new CanvasRoom(
        { send: () => (fail ? Promise.reject(new Error("dropped")) : new Promise<void>((r) => lands.push(r))) },
        "guest",
        undefined,
        undefined,
        () => {},
      );
      const c = await g.open("b-1/c2");
      lands.splice(0).forEach((f) => f());
      c.edit([el("a", 1)], {});
      await vi.advanceTimersByTimeAsync(BATCH_MS);
      expect(lands).toHaveLength(1);
      let done = false;
      const flushed = g.flushNow("b-1/c2").then(() => (done = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(false);
      lands[0]();
      await flushed;
      fail = true;
      c.edit([el("b", 1)], {});
      await vi.advanceTimersByTimeAsync(BATCH_MS);
      fail = false;
      await expect(g.flushNow("b-1/c2")).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
