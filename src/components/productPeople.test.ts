// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { Product, ProductLink } from "./shippedLogic";
const app = vi.hoisted(() => ({ setView: vi.fn(), render: vi.fn(), call: vi.fn() }));
vi.mock("../app", () => app);
const { shippedView } = await import("./shippedView");
const { keepingFocus } = await import("../dom");
const { closeSidePanel } = await import("./sidePanel");

const product = (o: Partial<Product> = {}): Product => ({
  id: "p1.docs", project: "p1", name: "Metrics dashboard", url: "https://ydp-p1.yoke-is.workers.dev", visibility: "private", can_switch: true,
  state: "live", description: null, built_by: "Wren Ito", deployed_at: 1_797_000_000, ...o,
});
const ada: ProductLink = { id: "a".repeat(32), used: new Date(new Date().getFullYear(), 11, 16, 9).getTime(), name: "Ada" };
const sam: ProductLink = { id: "b".repeat(32), used: null, name: "Sam" };
const URL_ = "https://relay.example.test/preview/ydp-p1#link=the-secret";

let n = 0;
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0)); };
const $ = <T extends HTMLElement = HTMLElement>(css: string) => document.querySelector<T>(css);
const panel = () => $(".side-panel")!;
const access = () => $(".shipped-access")!.textContent;
const rows = () => [...document.querySelectorAll(".shipped-people li")].map((li) => li.textContent);
const press = (label: string) => {
  const b = [...panel().querySelectorAll<HTMLButtonElement>("button")].find((x) => x.textContent === label || x.getAttribute("aria-label") === label)!;
  b.focus();
  b.click();
};
const calls = (cmd: string) => app.call.mock.calls.filter(([c]) => c === cmd).map(([, a]) => a);
const name = (value: string) => { $<HTMLInputElement>(".shipped-people input")!.value = value; };

/** What each command answers; an Error or a stopped refusal is thrown, a function is called. */
let answers: Record<string, unknown>;
/** What each clipboard write began with: a text, or a promise of one. */
let written: Promise<string>[];

/** Open Shipped on `products`, with the first one's panel open. */
async function opened(...products: Product[]) {
  const p = { id: `people${++n}`, name: "P" } as never;
  answers = { products, product_links: [], ...answers };
  const draw = () => keepingFocus(() => document.body.replaceChildren(shippedView(p)));
  app.render.mockImplementation(draw);
  draw();
  await flush();
  $<HTMLButtonElement>(".shipped-open")!.click();
}

beforeEach(() => {
  vi.clearAllMocks();
  document.body.replaceChildren();
  answers = {};
  written = [];
  app.call.mockImplementation(async (cmd: string, args: unknown) => {
    const a = answers[cmd];
    const is = typeof a === "function" ? await (a as (x: unknown) => unknown)(args) : a;
    if (is instanceof Error || (is as { kind?: string } | null)?.kind === "stopped") throw is;
    return is ?? null;
  });
  vi.stubGlobal("ClipboardItem", class { constructor(readonly data: Record<string, Promise<Blob>>) {} });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    write: vi.fn(async ([item]: { data: Record<string, Promise<Blob>> }[]) => {
      const text = item.data["text/plain"].then((b) => b.text());
      written.push(text);
      await text;
    }),
    writeText: vi.fn(async (t: string) => { written.push(Promise.resolve(t)); }),
  } });
});

it("names only the owner and Admins as always let in when the product is Admins only", async () => {
  await opened(product({ admins_only: true }));
  await flush();
  expect($(".shipped-members")!.textContent).toBe("The project's owner and Admins, signed in");
  panel().querySelector<HTMLButtonElement>(".shipped-visibility button")!.click();
  await flush();
  expect(calls("site_access_set")).toEqual([]);
});

it("says who can open a private product, and names each link's person", async () => {
  await opened(product());
  expect(access()).toBe("Checking…");
  expect($(".shipped-people")).toBeNull();
  await flush();
  expect(calls("product_links")).toEqual([{ id: "p1.docs" }]);
  expect(access()).toBe("Signed-in project members");
  expect(rows()).toEqual([]);

  answers.product_links = [ada, sam, { ...sam, id: "c".repeat(32), name: null }];
  await opened(product());
  await flush();
  expect(access()).toBe("Signed-in project members, and anyone who used a link below");
  expect(rows()).toEqual(["For Ada · used Dec 16Remove", "For Sam · not used yetRemove", "Unnamed link · not used yetRemove"]);
});

it("says when the links can't be read, never that there are none", async () => {
  answers.product_links = new Error("offline");
  await opened(product());
  await flush();
  expect(access()).toBe("Signed-in project members, and anyone you gave a link");
  expect($(".shipped-people [role=alert]")!.textContent).toBe("Couldn't read this product's links.");
  answers.product_links = [ada];
  press("Try again");
  expect(access()).toBe("Checking…");
  await flush();
  expect($(".shipped-people [role=alert]")).toBeNull();
  expect(rows()).toEqual(["For Ada · used Dec 16Remove"]);
});

it.each([
  ["public", { visibility: "public" }],
  ["paused", { state: "paused", can_switch: false }],
  ["down", { visibility: null, state: "down", can_switch: false }],
  ["unread", { visibility: null, state: "unknown", can_switch: false }],
] as [string, Partial<Product>][])("offers no links for a %s product", async (_, is) => {
  await opened(product(is));
  await flush();
  expect(calls("product_links")).toEqual([]);
  expect($(".shipped-people")).toBeNull();
});

it("makes a link for the person named and copies it, from inside the press", async () => {
  await opened(product());
  await flush();
  press("Secret link");
  expect(document.activeElement).toBe($(".shipped-people input"));
  expect(panel().textContent).toContain("Works once, for 7 days.");
  // Nothing to call it by yet.
  press("Copy link");
  expect(calls("product_link_make")).toEqual([]);

  let give!: (url: string) => void;
  answers.product_link_make = () => new Promise((r) => { give = r; });
  name("Sam");
  press("Copy link");
  // WebKit refuses a write that begins after an await.
  expect(written).toHaveLength(1);
  expect(calls("product_link_make")).toEqual([{ id: "p1.docs", name: "Sam", shared: false }]);
  press("Copying…");
  expect(calls("product_link_make")).toHaveLength(1);
  answers.product_links = [sam];
  give(URL_);
  await flush();
  expect(await written[0]).toBe(URL_);
  expect(rows()).toEqual(["For Sam · not used yetRemove"]);
  expect(access()).toBe("Signed-in project members, and anyone who used a link below");
  expect($(".shipped-people [role=status]")!.textContent).toBe("Link for Sam copied.");
  expect($(".shipped-people input")).toBeNull();
  expect(document.activeElement!.textContent).toBe("Secret link");
  expect(document.body.innerHTML).not.toContain("the-secret");
});

it("copies the same link again when the first copy failed, without making another", async () => {
  await opened(product());
  await flush();
  press("Secret link");
  answers.product_link_make = URL_;
  vi.mocked(navigator.clipboard.write).mockRejectedValueOnce(new Error("NotAllowedError"));
  name("Sam");
  press("Copy link");
  answers.product_links = [sam];
  await flush();
  expect($(".shipped-people [role=alert]")!.textContent).toBe("The link is made but wasn't copied. Press Copy link again.");
  expect(rows()).toEqual(["For Sam · not used yetRemove"]);
  expect(document.body.innerHTML).not.toContain("the-secret");
  press("Copy link");
  await flush();
  expect(calls("product_link_make")).toHaveLength(1);
  expect(await written.at(-1)).toBe(URL_);
  expect($(".shipped-people [role=status]")!.textContent).toBe("Link for Sam copied.");
});

it("brings the form back when a link it was making couldn't be copied, so the link can be", async () => {
  await opened(product());
  await flush();
  press("Secret link");
  let give!: (url: string) => void;
  answers.product_link_make = () => new Promise((r) => { give = r; });
  vi.mocked(navigator.clipboard.write).mockRejectedValueOnce(new Error("NotAllowedError"));
  name("Sam");
  press("Copy link");
  press("Cancel");
  expect($(".shipped-people input")).toBeNull();
  give(URL_);
  await flush();
  expect($<HTMLInputElement>(".shipped-people input")!.value).toBe("Sam");
  expect($(".shipped-people [role=alert]")!.textContent).toBe("The link is made but wasn't copied. Press Copy link again.");
  press("Copy link");
  await flush();
  expect(await written.at(-1)).toBe(URL_);
  expect(calls("product_link_make")).toHaveLength(1);
});

it("never copies a link that was removed", async () => {
  await opened(product());
  await flush();
  press("Secret link");
  answers.product_link_make = URL_;
  vi.mocked(navigator.clipboard.write).mockRejectedValueOnce(new Error("NotAllowedError"));
  name("Sam");
  press("Copy link");
  answers.product_links = [sam];
  await flush();
  press("Remove the link for Sam");
  await flush();
  press("Copy link");
  await flush();
  expect(calls("product_link_make")).toHaveLength(2);
});

it("makes a new link when the name changed after a failed copy", async () => {
  await opened(product());
  await flush();
  press("Secret link");
  answers.product_link_make = URL_;
  vi.mocked(navigator.clipboard.write).mockRejectedValueOnce(new Error("NotAllowedError"));
  name("Sam");
  press("Copy link");
  await flush();
  name("Ada");
  press("Copy link");
  await flush();
  expect(calls("product_link_make").map((a) => (a as { name: string }).name)).toEqual(["Sam", "Ada"]);
});

it("says why a link wasn't made, and keeps the name", async () => {
  await opened(product());
  await flush();
  press("Secret link");
  for (const [why, says] of [
    [new Error("This product has 50 links, the most it can. Remove one first."), "This product has 50 links, the most it can. Remove one first."],
    [{ kind: "stopped", message: "Everything is stopped. Resume to add people to a product." }, "Everything is stopped. Resume to add people to a product."],
  ] as const) {
    answers.product_link_make = why;
    name("Sam");
    press("Copy link");
    await flush();
    expect($(".shipped-people [role=alert]")!.textContent).toBe(says);
    expect($<HTMLInputElement>(".shipped-people input")!.value).toBe("Sam");
  }
});

it("removes a link and reads the list again, whether or not it went through", async () => {
  answers.product_links = [ada, sam];
  await opened(product());
  await flush();
  answers.product_link_remove = () => { answers.product_links = [ada]; };
  press("Remove the link for Sam");
  expect(rows()).toEqual(["For Ada · used Dec 16Remove", "For Sam · not used yetRemoving…"]);
  await flush();
  expect(calls("product_link_remove")).toEqual([{ id: "p1.docs", link: sam.id }]);
  expect(rows()).toEqual(["For Ada · used Dec 16Remove"]);
  expect(document.activeElement!.textContent).toBe("Secret link");
  answers.product_link_remove = new Error("The link wasn't removed. Try again in a minute.");
  press("Remove the link for Ada");
  await flush();
  expect($(".shipped-people [role=alert]")!.textContent).toBe("The link wasn't removed. Try again in a minute.");
  expect(rows()).toEqual(["For Ada · used Dec 16Remove"]);
  answers.product_links = new Error("offline");
  press("Remove the link for Ada");
  await flush();
  expect(access()).toBe("Signed-in project members, and anyone you gave a link");
});

it("keeps a name being typed across redraws, and Escape closes the form before the panel", async () => {
  await opened(product());
  await flush();
  press("Secret link");
  const field = $<HTMLInputElement>(".shipped-people input")!;
  field.value = "Sa";
  field.setSelectionRange(1, 1);
  app.render();
  expect($(".shipped-people input")).toBe(field);
  expect([field.value, field.selectionStart, document.activeElement]).toEqual(["Sa", 1, field]);
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  field.dispatchEvent(escape);
  expect(escape.defaultPrevented).toBe(true);
  expect($(".shipped-people input")).toBeNull();
  expect(document.activeElement!.textContent).toBe("Secret link");
  expect(panel()).not.toBeNull();
  press("Secret link");
  expect($<HTMLInputElement>(".shipped-people input")!.value).toBe("");
  press("Cancel");
  expect(document.activeElement!.textContent).toBe("Secret link");
  expect(closeSidePanel()).toBe(true);
});

it("shows a product only its own links, and reads them again each time its panel opens", async () => {
  const held: ((links: ProductLink[]) => void)[] = [];
  answers.product_links = () => new Promise((r) => held.push(r as (links: ProductLink[]) => void));
  await opened(product(), product({ id: "p1", name: "Log viewer" }));
  $<HTMLButtonElement>('.shipped-open[aria-label="Log viewer details"]')!.click();
  await flush();
  expect(calls("product_links")).toEqual([{ id: "p1.docs" }, { id: "p1" }]);
  held[1]([sam]);
  held[0]([ada]);
  await flush();
  expect(rows()).toEqual(["For Sam · not used yetRemove"]);
  $<HTMLButtonElement>(".side-panel-close")!.click();
  $<HTMLButtonElement>('.shipped-open[aria-label="Log viewer details"]')!.click();
  expect(access()).toBe("Checking…");
  await flush();
  expect(calls("product_links")).toHaveLength(3);
});

it("reads the links again once a product that went public is private again", async () => {
  const pr = product();
  answers.product_links = [sam];
  await opened(pr);
  await flush();
  answers.site_access_set = (a: { access: string }) => { pr.visibility = a.access === "public" ? "public" : "private"; };
  press("Public");
  press("Make public");
  await flush();
  expect(access()).toBe("Anyone with the link");
  expect($(".shipped-people")).toBeNull();
  answers.product_links = [ada, sam];
  press("Private");
  await flush();
  expect(rows()).toEqual(["For Ada · used Dec 16Remove", "For Sam · not used yetRemove"]);
});

it("offers project members, an email invite or a secret link, and one click on Private opens that choice", async () => {
  const pr = product({ visibility: "public" });
  await opened(pr);
  $<HTMLButtonElement>(".side-panel-close")!.click();
  expect($(".side-panel")).toBeNull();
  answers.site_access_set = () => { pr.visibility = "private"; };
  const tilePrivate = () => [...document.querySelectorAll<HTMLButtonElement>(".shipped-tile .shipped-visibility button")].find((b) => b.textContent === "Private")!;
  tilePrivate().click();
  await flush();
  expect(calls("site_access_set")).toEqual([{ id: "p1.docs", access: "permissioned" }]);
  expect($(".shipped-members")!.textContent).toBe("Project members, signed in");
  expect([...document.querySelectorAll(".shipped-way")].map((b) => b.textContent)).toEqual(["Invite by email", "Secret link"]);
  // Already private, it changes nothing and goes to the choice.
  tilePrivate().click();
  expect(calls("site_access_set")).toHaveLength(1);
  expect(document.activeElement!.textContent).toBe("Invite by email");
  // Nor does it drop an address being typed.
  press("Invite by email");
  name("sam@exam");
  tilePrivate().click();
  expect($<HTMLInputElement>(".shipped-people input")!.value).toBe("sam@exam");
  expect(document.activeElement).toBe($(".shipped-people input"));
});

it("opens a message to the address typed, and keeps the address when none opened", async () => {
  await opened(product());
  await flush();
  press("Invite by email");
  expect(document.activeElement).toBe($('.shipped-people input[type="email"]'));
  press("Write email");
  expect(calls("product_link_email")).toEqual([]);
  answers.product_link_email = new Error("Couldn't open your mail app. Use Secret link instead.");
  name("sam@example.com");
  press("Write email");
  await flush();
  expect($(".shipped-people [role=alert]")!.textContent).toBe("Couldn't open your mail app. Use Secret link instead.");
  expect($<HTMLInputElement>(".shipped-people input")!.value).toBe("sam@example.com");
  answers.product_link_email = () => { answers.product_links = [{ ...sam, name: "sam@example.com" }]; };
  press("Write email");
  await flush();
  expect(calls("product_link_email").at(-1)).toEqual({ id: "p1.docs", name: "Metrics dashboard", email: "sam@example.com" });
  expect($(".shipped-people [role=status]")!.textContent).toBe("The message to sam@example.com is open in your mail app. Send it from there.");
  expect(rows()).toEqual(["For sam@example.com · not used yetRemove"]);
  expect(document.activeElement!.textContent).toBe("Invite by email");
  expect(calls("product_link_make")).toEqual([]);
  expect(written).toHaveLength(0);
});

const HOUR = 3_600_000;
const mia = { id: "1".repeat(32), at: new Date(new Date().getFullYear(), 11, 30, 9).getTime(), name: "Mia Lee" };
const odd = { id: "2".repeat(32), at: mia.at, name: "<img src=x>\nMia Lee" };
const nameless = { id: "3".repeat(32), at: mia.at, name: null };
const press_ = (o: Partial<ProductLink> = {}): ProductLink => ({ id: "c".repeat(32), used: mia.at, name: "Press list", people: [mia, odd, nameless], limit: 25, taken: 4, expires: Date.now() + 100 * HOUR, ...o });
const question = () => $(".ask-link p")?.textContent;
const focused = () => document.activeElement!.textContent;

it("makes one link for several people, and says why when the server has none", async () => {
  await opened(product());
  await flush();
  press("Secret link");
  press("Several people");
  expect($(".shipped-kind [aria-pressed=true]")!.textContent).toBe("Several people");
  expect($(".shipped-people input")!.getAttribute("aria-label")).toBe("What do you call it?");
  expect(panel().textContent).toContain("Lets in up to 25 people, for 7 days. Anyone who gets hold of it can take a place.");
  answers.product_link_make = new Error("Links for several people aren't available yet.");
  name("Press list");
  press("Copy link");
  await flush();
  expect($(".shipped-people [role=alert]")!.textContent).toBe("Links for several people aren't available yet.");
  // Made but not copied, it isn't what a press for one person copies.
  answers.product_link_make = URL_;
  vi.mocked(navigator.clipboard.write).mockRejectedValueOnce(new Error("NotAllowedError"));
  press("Copy link");
  await flush();
  press("One person");
  press("Copy link");
  await flush();
  expect(calls("product_link_make").map((a) => (a as { shared: boolean }).shared)).toEqual([true, true, false]);
});

it("names who is in by a link as plain text, with the places left", async () => {
  answers.product_links = [press_()];
  await opened(product());
  await flush();
  expect(rows()[0]).toMatch(/^Press list · 3 people in · 21 of 25 places left · open until /);
  expect(rows().slice(1)).toEqual(["Mia Lee · Dec 30Remove", "<img src=x>\nMia Lee · Dec 30Remove", "Name unavailable · Dec 30Remove"]);
  expect($(".shipped-people img")).toBeNull();
  expect(panel().textContent).toContain("a name is no proof of who someone is");
});

it.each([
  ["full", { taken: 25 }, "all 25 places taken"],
  ["closed", { expires: Date.now() - HOUR }, "closed to new people"],
])("offers no Stop new people on a %s link", async (_, is, says) => {
  answers.product_links = [press_(is)];
  await opened(product());
  await flush();
  expect(rows()[0]).toContain(`Press list · 3 people in · ${says}`);
  expect(panel().textContent).not.toContain("Stop new people");
});

it.each([
  ["Remove Mia Lee, in since Dec 30", "Remove", "product_link_person_remove", { person: mia.id }, ["loses the access this link gave", "No link for several people lets them open this page again until you take it down", "A link for one person does", "another Yoke account"], "Removed Mia Lee."],
  ["Stop new people on Press list", "Stop new people", "product_link_close", {}, ["nobody new can come in", "can't be opened again", "Anyone already in keeps access. If nobody is, the link leaves this list"], "Nobody new can use that link now."],
  ["Remove the link Press list", "Remove link", "product_link_remove", {}, ["This ends the link for everyone", "Anyone who came in by it loses access too", "Project members keep theirs"], undefined],
])("%s: says what it does before it does it, and says a refusal", async (label, yes, cmd, args, says, note) => {
  // Someone may have come in since the list was read, so what it says of them holds for an empty one too.
  answers.product_links = [press_("person" in args ? {} : { people: [] })];
  await opened(product());
  await flush();
  press(label);
  for (const words of says) expect(question()).toContain(words);
  expect(focused()).toBe("Cancel");
  app.render();
  expect(focused()).toBe("Cancel");
  press("Cancel");
  expect(question()).toBeUndefined();
  expect(document.activeElement!.getAttribute("aria-label")).toBe(label);
  expect(calls(cmd)).toEqual([]);

  const answer = () => [...document.querySelectorAll<HTMLButtonElement>(".ask-link button")].find((b) => b.textContent === yes)!;
  answers[cmd] = new Error("Couldn't reach Yoke's server.");
  press(label);
  answer().focus();
  answer().click();
  await flush();
  expect($(".shipped-people [role=alert]")!.textContent).toBe("Couldn't reach Yoke's server.");
  expect(rows()).toHaveLength("person" in args ? 4 : 1);
  answers[cmd] = null;
  press(label);
  answer().focus();
  answer().click();
  await flush();
  expect(calls(cmd).at(-1)).toEqual({ id: "p1.docs", link: "c".repeat(32), ...args });
  expect($(".shipped-people [role=status]")?.textContent).toBe(note);
  expect(focused()).toBe("Secret link");
});
