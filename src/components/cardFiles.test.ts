// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ render: vi.fn(), call: vi.fn(), state: { joined: [] as { room: string; access: string }[] } }));
vi.mock("../app", () => app);
const role = vi.hoisted(() => ({ is: "host", library: true }));
vi.mock("../role", () => ({ roleIn: () => role.is, featuresIn: () => ({ library: role.library }), joinedIn: (id: string) => app.state.joined.find((v) => v.room === id) }));
const platform = vi.hoisted(() => ({ browserGuest: false }));
vi.mock("../platform", () => platform);
type Item = { id: string; title: string; card?: string; added_at: number };
const library = vi.hoisted(() => ({ items: [] as Item[] | string, kept: [] as Item[], read: 0 }));
vi.mock("./libraryView", async () => {
  const { h } = await import("../dom");
  return {
    libraryItemsIn: () => library.items,
    libraryTile: (_p: unknown, i: Item) => h("button", { class: "lib-tile", "data-item": i.id }, i.title),
    readLibrary: () => library.read++,
    keptInLibrary: (_p: string, i: Item) => {
      library.kept.push(i);
      if (Array.isArray(library.items)) library.items = [i, ...library.items];
    },
  };
});

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } } as never;
const file = (name: string, size = 3) => new File([new Uint8Array(size)], name, { type: "image/png" });

function held<T>() {
  let answer!: (v: T) => void;
  let fail!: (e: unknown) => void;
  const promise = new Promise<T>((a, f) => ((answer = a), (fail = f)));
  return { promise, answer, fail };
}

beforeEach(() => {
  vi.resetModules();
  app.call.mockReset();
  app.render.mockReset();
  role.is = "host";
  role.library = true;
  app.state.joined = [];
  platform.browserGuest = false;
  library.items = [];
  library.kept = [];
  library.read = 0;
});

/** Invited to `p` as `access`, and to a project joined before it in a role with other rights. */
const invited = (access: string) => {
  role.is = "guest";
  app.state.joined = [{ room: "other", access: access === "viewer" ? "owner" : "viewer" }, { room: "p", access }];
};

describe("a card's Files", () => {
  it("adds a file to the Library on the card, and the card shows it", async () => {
    const { addToCard, cardFiles } = await import("./cardFiles");
    const empty = cardFiles(p, "yoke-e1", true)!;
    expect(empty.querySelector("h3")!.textContent).toBe("Files");
    expect(empty.querySelector("p.muted")!.textContent).toBe("Files added here are kept in the Library, labelled with this epic.");
    expect(empty.querySelector("button.card-files-add")!.textContent).toBe("Add files");
    expect(empty.querySelector(".card-files-unread")).toBeNull();
    const out = held<Item>();
    app.call.mockReturnValueOnce(out.promise);
    const going = addToCard(p, "yoke-e1", [file("plan.png")]);
    await vi.waitFor(() => expect(app.call).toHaveBeenCalledOnce());
    expect(app.call).toHaveBeenCalledWith("library_add", { id: "p", item: { kind: "file", title: "plan.png", mime: "image/png", data: "AAAA", card: "yoke-e1" } });
    // While it goes, the card says so.
    expect(cardFiles(p, "yoke-e1", true)!.querySelector(".card-files-adding")!.textContent).toBe("Adding plan.png…");
    out.answer({ id: "i1", title: "plan.png", card: "yoke-e1", added_at: 2 });
    await going;
    const shown = cardFiles(p, "yoke-e1", true)!;
    expect(shown.querySelector("h3")!.textContent).toBe("Files (1)");
    expect([...shown.querySelectorAll(".lib-tile")].map((t) => t.textContent)).toEqual(["plan.png"]);
    expect(shown.querySelector(".card-files-adding")).toBeNull();
    // The same tiles, for a card that lists another's.
    const { cardTiles } = await import("./cardFiles");
    expect(cardTiles(p, "yoke-e1").map((t) => t.textContent)).toEqual(["plan.png"]);
    expect(cardTiles(p, "yoke-t2")).toEqual([]);
    // Another card lists none of it.
    expect(cardFiles(p, "yoke-t2", false)!.querySelector(".lib-tile")).toBeNull();
  });

  it("says why an add failed, keeps the others going, and refuses a file over 25 MB unsent", async () => {
    const { addToCard, cardFiles } = await import("./cardFiles");
    app.call.mockRejectedValueOnce({ kind: "invalid", message: "This project is no longer in Yoke." }).mockResolvedValueOnce({ id: "i2", title: "b.png", card: "yoke-t2", added_at: 3 });
    await addToCard(p, "yoke-t2", [file("a.png"), file("huge.png", 25 * 1024 * 1024 + 1), file("b.png")]);
    expect(app.call).toHaveBeenCalledTimes(2);
    const shown = cardFiles(p, "yoke-t2", false)!;
    expect(shown.querySelector(".card-files-error")!.textContent).toBe("Couldn't add a.png: This project is no longer in Yoke. huge.png is too big for the Library (25 MB at most).");
    expect([...shown.querySelectorAll(".lib-tile")].map((t) => t.textContent)).toEqual(["b.png"]);
    // The next add starts without the old reason.
    app.call.mockResolvedValueOnce({ id: "i3", title: "c.png", card: "yoke-t2", added_at: 4 });
    await addToCard(p, "yoke-t2", [file("c.png")]);
    expect(cardFiles(p, "yoke-t2", false)!.querySelector(".card-files-error")).toBeNull();
  });

  it("a card closed or another opened while an add goes still keeps the file on its own card", async () => {
    const { addToCard, cardFiles, cardFilesKey } = await import("./cardFiles");
    const out = held<Item>();
    app.call.mockReturnValueOnce(out.promise);
    const going = addToCard(p, "yoke-t1", [file("a.png")]);
    await vi.waitFor(() => expect(app.call).toHaveBeenCalledOnce());
    const before = cardFilesKey(p, "yoke-t1");
    expect(cardFiles(p, "yoke-t9", false)!.querySelector(".card-files-adding")).toBeNull();
    out.answer({ id: "i1", title: "a.png", card: "yoke-t1", added_at: 2 });
    await going;
    // The open card's key moves, so the Board redraws it.
    expect(cardFilesKey(p, "yoke-t1")).not.toBe(before);
    expect(library.kept.map((i) => i.card)).toEqual(["yoke-t1"]);
  });

  it.each(["owner", "lead", "collaborator"])("an invited %s adds a file on the card", async (access) => {
    invited(access);
    const { addToCard, cardFiles } = await import("./cardFiles");
    expect(cardFiles(p, "yoke-t1", false)!.querySelector("button.card-files-add")).not.toBeNull();
    app.call.mockResolvedValueOnce({ id: "i1", title: "a.png", card: "yoke-t1", added_at: 1 });
    await addToCard(p, "yoke-t1", [file("a.png")]);
    expect(app.call.mock.calls[0]).toMatchObject(["library_add", { item: { card: "yoke-t1", title: "a.png" } }]);
    expect(cardFiles(p, "yoke-t1", false)!.querySelector(".lib-tile")!.textContent).toBe("a.png");
  });

  it("an invited person whose Library read failed has it read again after their add", async () => {
    invited("collaborator");
    library.items = "The host didn't answer.";
    const { addToCard } = await import("./cardFiles");
    app.call.mockResolvedValueOnce({ id: "i1", title: "a.png", card: "yoke-t1", added_at: 1 });
    await addToCard(p, "yoke-t1", [file("a.png")]);
    expect(library.read).toBe(1);
  });

  it("an invited person's Library not opened yet is read once after their add, so the file shows", async () => {
    invited("collaborator");
    library.items = "unread";
    const { addToCard, cardFiles } = await import("./cardFiles");
    expect(cardFiles(p, "yoke-t1", false)!.querySelector(".card-files-unread")!.textContent).toBe("Open the Library to see files already on this task.");
    expect(library.read).toBe(0);
    app.call.mockResolvedValueOnce({ id: "i1", title: "a.png", card: "yoke-t1", added_at: 1 });
    await addToCard(p, "yoke-t1", [file("a.png")]);
    expect(library.read).toBe(1);
  });

  it("a project on the server has no Library, so its cards take no files", async () => {
    invited("collaborator");
    role.library = false;
    const { cardFiles } = await import("./cardFiles");
    expect(cardFiles(p, "yoke-t1", false)).toBeNull();
  });

  it("an invited Viewer sees the files but adds none; with none there, nothing", async () => {
    invited("viewer");
    const { cardFiles } = await import("./cardFiles");
    expect(cardFiles(p, "yoke-t1", false)).toBeNull();
    library.items = [{ id: "i1", title: "a.png", card: "yoke-t1", added_at: 1 }];
    const shown = cardFiles(p, "yoke-t1", false)!;
    expect(shown.querySelector(".lib-tile")!.textContent).toBe("a.png");
    expect(shown.querySelector("button.card-files-add")).toBeNull();
  });

  it("the browser web app adds none", async () => {
    platform.browserGuest = true;
    const { cardFiles } = await import("./cardFiles");
    expect(cardFiles(p, "yoke-t1", false)).toBeNull();
  });

  it("a file dropped on the section is added on the card", async () => {
    const { cardFiles } = await import("./cardFiles");
    app.call.mockResolvedValueOnce({ id: "i1", title: "d.png", card: "yoke-t1", added_at: 1 });
    const section = cardFiles(p, "yoke-t1", false)!;
    const drop = new Event("drop", { cancelable: true }) as Event & { dataTransfer: unknown };
    drop.dataTransfer = { files: [file("d.png")], types: ["Files"] };
    section.dispatchEvent(drop);
    await vi.waitFor(() => expect(library.kept.map((i) => i.title)).toEqual(["d.png"]));
    expect(app.call.mock.calls[0][1]).toMatchObject({ item: { card: "yoke-t1", title: "d.png" } });
  });

  it("after an add, a Library whose read failed is read again, so the file shows", async () => {
    library.items = "The disk said no.";
    const { addToCard } = await import("./cardFiles");
    app.call.mockResolvedValueOnce({ id: "i1", title: "a.png", card: "yoke-t1", added_at: 1 });
    await addToCard(p, "yoke-t1", [file("a.png")]);
    expect(library.read).toBe(1);
  });

  it("a failure from one add is kept while another add to the same card is still going", async () => {
    const { addToCard, cardFiles } = await import("./cardFiles");
    const first = held<Item>();
    app.call.mockReturnValueOnce(first.promise).mockRejectedValueOnce({ kind: "invalid", message: "No." });
    const a = addToCard(p, "yoke-t1", [file("a.png")]);
    await vi.waitFor(() => expect(app.call).toHaveBeenCalledOnce());
    await addToCard(p, "yoke-t1", [file("b.png")]);
    // A third add that starts while the first is still out leaves b.png's reason.
    app.call.mockResolvedValueOnce({ id: "i3", title: "c.png", card: "yoke-t1", added_at: 3 });
    await addToCard(p, "yoke-t1", [file("c.png")]);
    first.fail({ kind: "invalid", message: "Also no." });
    await a;
    expect(cardFiles(p, "yoke-t1", false)!.querySelector(".card-files-error")!.textContent).toBe("Couldn't add b.png: No. Couldn't add a.png: Also no.");
  });

  it("the Add files button keeps its place on a redraw", async () => {
    const { cardFiles } = await import("./cardFiles");
    expect(cardFiles(p, "yoke-t1", false)!.querySelector<HTMLElement>("button.card-files-add")!.dataset.focusKey).toBe("card-files-add:p:yoke-t1");
  });

  it("a file that works on a retry takes its earlier reason away", async () => {
    const { addToCard, cardFiles } = await import("./cardFiles");
    const first = held<Item>();
    app.call.mockReturnValueOnce(first.promise).mockRejectedValueOnce({ kind: "invalid", message: "No." }).mockResolvedValueOnce({ id: "i2", title: "b.png", card: "yoke-t1", added_at: 2 });
    const a = addToCard(p, "yoke-t1", [file("a.png")]);
    await vi.waitFor(() => expect(app.call).toHaveBeenCalledOnce());
    await addToCard(p, "yoke-t1", [file("b.png")]);
    expect(cardFiles(p, "yoke-t1", false)!.querySelector(".card-files-error")!.textContent).toBe("Couldn't add b.png: No.");
    await addToCard(p, "yoke-t1", [file("b.png")]);
    expect(cardFiles(p, "yoke-t1", false)!.querySelector(".card-files-error")).toBeNull();
    first.answer({ id: "i1", title: "a.png", card: "yoke-t1", added_at: 1 });
    await a;
  });

  it("of two files with one name in a batch, the one that failed still says so", async () => {
    const { addToCard, cardFiles } = await import("./cardFiles");
    app.call.mockRejectedValueOnce({ kind: "invalid", message: "No." }).mockResolvedValueOnce({ id: "i2", title: "a.png", card: "yoke-t1", added_at: 2 });
    await addToCard(p, "yoke-t1", [file("a.png"), file("a.png")]);
    expect(cardFiles(p, "yoke-t1", false)!.querySelector(".card-files-error")!.textContent).toBe("Couldn't add a.png: No.");
  });
});

