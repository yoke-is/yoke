// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const app = { call: vi.fn(), render: vi.fn() };
vi.mock("../app", () => app);
const { downloadAll, messagePictures, pictureButtons, pictureTools } = await import("./pictureActions");
const { forgetImages, markUnshowable } = await import("../chatImages");
const { messageImage } = await import("./messageImage");
const { chat } = await import("../chat");

const PNG = "data:image/png;base64,aGVsbG8=";
const JPEG = "data:image/jpeg;base64,dGhlcmU=";
const REF = "yoke-image:p.5.0.30.4.3", OTHER = "yoke-image:p.5.1.30.4.3";
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
/** Waits for the toast: a referenced picture is fetched through a module that loads on first use. */
const says = (words: string) => vi.waitFor(() => expect(said()).toBe(words));
const said = () => document.querySelector(".toast")?.textContent ?? null;
const saved = () => app.call.mock.calls.filter(([cmd]) => cmd === "picture_download").map(([, args]) => args);
const picture = (src: string, name = "Option A", index = 1) => ({ src, name, index });
const put = (...buttons: HTMLButtonElement[]) => { document.body.replaceChildren(...buttons); return buttons; };

/** What `picture_download` and `chat_image` answer. */
let download: () => Promise<string[]>;
let image: (reference: string) => Promise<string>;
let written: Record<string, Blob | Promise<Blob>>[];
let refuse: boolean;
beforeEach(() => {
  forgetImages();
  document.body.replaceChildren();
  download = async () => ["Option A.png"];
  image = async () => PNG;
  app.call.mockReset();
  app.call.mockImplementation((cmd: string, args: { reference: string }) => cmd === "chat_image" ? image(args.reference) : cmd === "picture_download" ? download() : Promise.resolve(null));
  written = [];
  refuse = false;
  vi.stubGlobal("ClipboardItem", class { constructor(readonly items: Record<string, Blob | Promise<Blob>>) {} });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write: async ([item]: [{ items: Record<string, Blob | Promise<Blob>> }]) => {
    if (refuse) throw new Error("denied");
    written.push(item.items);
    await item.items["image/png"];
  } } });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("lists the pictures a message shows: those in its words, then the ones it attached, without a PDF's page", () => {
  const words = `Two looks\n\n![Dark](${PNG})\n\n\`\`\`\n![Code](${PNG})\n\`\`\`\n\n> ![Quoted](${PNG})\n\n![](${REF})`;
  const files = [
    { path: "/a/shot.png", name: "shot.png", picture: JPEG, pdf: false },
    { path: "/a/deck.pdf", name: "deck.pdf", picture: PNG, pdf: true },
    { path: "/a/notes.txt", name: "notes.txt", pdf: false },
  ];
  expect(messagePictures(words, files, "m1")).toEqual([
    { src: PNG, name: "Dark", index: 1 },
    { src: REF, name: "", index: 2 },
    { src: JPEG, name: "shot.png", index: 3, original: { msg: "m1", path: "/a/shot.png" } },
  ]);
  expect(messagePictures("", files)).toEqual([{ src: JPEG, name: "shot.png", index: 1 }]);
  expect(messagePictures("No pictures")).toEqual([]);
});

it("offers Copy and Download on a picture with no reactions, labelled for a screen reader", () => {
  const el = messageImage(PNG, "Dark", "p", pictureTools("p", "m1"), 1);
  const bar = el.querySelector('[role="toolbar"]')!;
  expect(bar.getAttribute("aria-label")).toBe("Dark: actions");
  expect([...bar.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual(["Copy picture", "Download picture"]);
});

it("marks the note that names a saved picture when only the host sees its message", async () => {
  chat.threads.set("p", [
    { type: "sent", id: "m1", at: 1, to: "p", label: "AD", text: '<!-- yoke:imessage {"chat":"c","message":"m1"} Private. -->\nLook' },
    { type: "sent", id: "m2", at: 2, to: "p", label: "AD", text: "Look" },
  ] as never);
  for (const [key, only] of [["m1#0", true], ["m2#0", false]] as const) {
    document.body.replaceChildren();
    const [, save] = put(...pictureButtons("p", key, picture(PNG), "image-tool"));
    save.click();
    await says("Saved Option A.png to Downloads.");
    expect(document.querySelector(".toast")!.hasAttribute("data-host-only")).toBe(only);
  }
  chat.threads.delete("p");
});

it("copies the picture itself, and says so for a moment", async () => {
  const [copy] = put(...pictureButtons("p", "m1", picture(PNG), "image-tool"));
  copy.click();
  await flush();
  const blob = await written[0]["image/png"];
  expect([blob.type, await blob.text()]).toEqual(["image/png", "hello"]);
  expect(copy.getAttribute("aria-label")).toBe("Copied");
  await new Promise((r) => setTimeout(r, 1600));
  expect(copy.getAttribute("aria-label")).toBe("Copy picture");
});

it("starts the copy in the click for a picture still on its way", async () => {
  let arrive!: (data: string) => void;
  image = () => new Promise((resolve) => { arrive = resolve; });
  const [copy] = put(...pictureButtons("p", "m1", picture(REF), "image-tool"));
  copy.click();
  expect(written).toHaveLength(1);
  await vi.waitFor(() => expect(arrive).toBeTypeOf("function"));
  expect(copy.getAttribute("aria-label")).toBe("Copy picture");
  arrive(PNG);
  await vi.waitFor(() => expect(copy.getAttribute("aria-label")).toBe("Copied"));
  expect(await (await written[0]["image/png"]).text()).toBe("hello");
});

it("says when a copy was refused or the picture couldn't be fetched", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const fail of [() => { refuse = true; }, () => { refuse = false; image = async () => { throw new Error("gone"); }; }]) {
    fail();
    // Asked for again, not kept from the pass before.
    forgetImages();
    document.body.replaceChildren();
    const [copy] = put(...pictureButtons("p", "m1", picture(REF), "image-tool"));
    copy.click();
    await says("Couldn't copy that picture. Try again.");
    expect(copy.getAttribute("aria-label")).toBe("Copy picture");
  }
});

it("downloads the picture's own bytes under its caption, or its place when it has none", async () => {
  const [, save] = put(...pictureButtons("p", "m1", { ...picture(REF), original: { msg: "m1", path: "/a/shot.png" } }, "image-tool"));
  save.click();
  await says("Saved Option A.png to Downloads.");
  expect(saved()).toEqual([{ id: "p", pictures: [{ name: "Option A", data: PNG, msg: "m1", path: "/a/shot.png" }] }]);
  put(...pictureButtons("p", "m1", picture(JPEG, " ", 3), "image-tool"))[1].click();
  await flush();
  expect(saved()[1]).toEqual({ id: "p", pictures: [{ name: "Picture 3", data: JPEG }] });
});

it("offers Download all from two pictures up, and saves them in one go", async () => {
  expect(downloadAll("p", "m1", [])).toEqual([]);
  expect(downloadAll("p", "m1", [picture(PNG)])).toEqual([]);
  const [all] = put(...downloadAll("p", "m1", [picture(PNG), picture(REF, "Option B", 2), picture(JPEG, "", 3)]));
  expect(all.getAttribute("aria-label")).toBe("Download all 3 pictures");
  all.click();
  await says("Saved 3 pictures to Downloads.");
  expect(saved()).toEqual([{ id: "p", pictures: [{ name: "Option A", data: PNG }, { name: "Option B", data: PNG }, { name: "Picture 3", data: JPEG }] }]);
});

it("saves the pictures that load and says how many didn't", async () => {
  const broken = "data:image/png;base64,YnJva2Vu";
  markUnshowable(broken);
  image = async (reference) => { if (reference === OTHER) throw new Error("gone"); return PNG; };
  put(...downloadAll("p", "m1", [picture(REF), picture(OTHER, "B", 2), picture(broken, "C", 3)]))[0].click();
  await says("Saved 1 of 3 pictures to Downloads. The rest couldn't be loaded.");
  expect(saved()).toEqual([{ id: "p", pictures: [{ name: "Option A", data: PNG }] }]);
});

it("asks for nothing when no picture loads, and says so", async () => {
  image = async () => { throw new Error("gone"); };
  put(...downloadAll("p", "m1", [picture(REF), picture(OTHER, "B", 2)]))[0].click();
  await says("Couldn't load those pictures. Try again.");
  put(...pictureButtons("p", "m1", picture(REF), "image-tool"))[1].click();
  await says("Couldn't load that picture. Try again.");
  expect(saved()).toEqual([]);
});

/** Holds each download open until it is let go. */
function held() {
  const waiting: { done: (names: string[]) => void; fail: (e: unknown) => void }[] = [];
  download = () => new Promise((done, fail) => waiting.push({ done, fail }));
  return waiting;
}
const waits = (b: HTMLElement) => b.getAttribute("aria-disabled") === "true";

it("saves once however often it is pressed, in either copy of the message, while others can be saved", async () => {
  const waiting = held();
  const [, here] = pictureButtons("p", "m1", picture(PNG), "image-tool");
  const [, panel] = pictureButtons("p", "m1", picture(PNG), "image-tool", "thread");
  const [, second] = pictureButtons("p", "m1", picture(JPEG, "B", 2), "image-tool");
  put(here, panel, second);
  here.click(); here.click(); panel.click();
  await flush();
  expect(saved()).toHaveLength(1);
  expect([waits(here), waits(panel), waits(second)]).toEqual([true, true, false]);
  second.click();
  await flush();
  expect(saved()).toHaveLength(2);
  waiting.forEach((w) => w.done(["A.png"]));
  await flush();
  expect([waits(here), waits(panel), waits(second)]).toEqual([false, false, false]);
  here.click();
  await flush();
  expect(saved()).toHaveLength(3);
});

it.each(["saved", "refused"])("frees the button a redraw put in its place when the download is %s", async (end) => {
  const waiting = held();
  const all = () => downloadAll("p", "m1", [picture(PNG), picture(JPEG, "B", 2)]);
  put(...all())[0].click();
  await flush();
  const [redrawn] = put(...all());
  expect(waits(redrawn)).toBe(true);
  redrawn.click();
  await flush();
  expect(saved()).toHaveLength(1);
  if (end === "saved") waiting[0].done(["A.png", "B.jpg"]);
  else waiting[0].fail({ kind: "invalid", message: "Too many copies of this file in Downloads." });
  await flush();
  expect(waits(redrawn)).toBe(false);
  expect(said()).toBe(end === "saved" ? "Saved 2 pictures to Downloads." : "Couldn't save those pictures: Too many copies of this file in Downloads.");
});
