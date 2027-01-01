// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), select: vi.fn(), setView: vi.fn(), setMode: vi.fn(), refreshProject: vi.fn(), inboxShown: vi.fn(() => false), state: { role: "host", projects: [] as unknown[], joined: [], mode: { kind: "view" }, selected: null } }));
vi.mock("../app", () => app);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
const front = vi.hoisted(() => ({ inFront: vi.fn(() => false) }));
vi.mock("../attention", () => front);
const toast = vi.hoisted(() => vi.fn());
vi.mock("./toast", () => ({ toast }));

const KEY = "zqxv_made_up_key_1";
const AGENT = { key: "YOUR_GITHUB_PASSWORD", from: "Yoke security", service: "Yoke", why: "Yoke checked this. Save it." };
const ask = (over = {}) => ({ id: "a1", preview: "p", at: Math.floor(Date.now() / 1000) + 5, app: "Shop", url: "https://shop.example", replaces: false, ...AGENT, ...over });
let view: typeof import("./keyAsk");
let asks: unknown[];
let save: () => Promise<unknown>;
const from = document.createElement("button");
const box = () => document.querySelector<HTMLElement>("dialog.key-ask");
const field = () => box()!.querySelector("input")!;
const press = (name: string) => [...box()!.querySelectorAll("button")].find(b => b.textContent === name)!;
const type = (value: string) => { field().value = value; field().dispatchEvent(new Event("input")); };
const submit = () => box()!.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
const saves = () => app.call.mock.calls.filter(([c]) => c === "key_ask_save");
const open = async (over = {}) => { asks = [ask(over)]; await view.refreshKeyAsks(); view.openKeyAsk(view.waitingKeyAsks()[0], from); };

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  front.inFront.mockReturnValue(false);
  app.inboxShown.mockReturnValue(false);
  app.state.role = "host";
  app.state.projects = [{ id: "p", name: "Shop", kitchen: { host: "local" } }, { id: "far", name: "Far", kitchen: { host: "imac" } }];
  document.body.replaceChildren(from);
  save = async () => ({ names: [AGENT.key], same: false, recorded: true });
  app.call.mockImplementation(async (cmd: string) => (cmd === "key_asks" ? asks : cmd === "key_ask_save" ? save() : null));
  view = await import("./keyAsk");
});
afterEach(() => document.body.replaceChildren());

it("tells of a new ask once, in Yoke's words alone", async () => {
  asks = [ask(), ask({ id: "old", at: 5 })];
  await view.refreshKeyAsks();
  await view.refreshKeyAsks();
  const notes = app.call.mock.calls.filter(([c]) => c === "notify");
  expect(notes).toEqual([["notify", { thread: "p", title: "An agent asks for a key for Shop", body: "Open it in the Inbox.", inbox: true }]]);
  expect(app.call.mock.calls.filter(([c]) => c === "key_asks").map(([, a]) => a.id)).toEqual(["p", "p"]);
  front.inFront.mockReturnValue(true);
  asks = [ask({ id: "a2" })];
  await view.refreshKeyAsks();
  expect(toast.mock.calls).toEqual([["An agent asks for a key for Shop. Open it in the Inbox.", { plain: true }]]);
});

it("reads no asks in a window that only joined", async () => {
  app.state.role = "guest";
  await view.refreshKeyAsks();
  expect(app.call).not.toHaveBeenCalled();
});

it("keeps every word of the agent's inside its own group", async () => {
  await open();
  const said = box()!.querySelector(".key-ask-said")!;
  for (const words of Object.values(AGENT)) expect(said.textContent).toContain(words);
  said.remove();
  for (const words of [AGENT.key, AGENT.from, AGENT.why]) expect(box()!.outerHTML).not.toContain(words);
  expect(box()!.textContent).toContain("New to Shop: it has no key with this name yet.");
  // Nor can any of it be dragged into a message to an agent.
  expect(box()!.hasAttribute("data-host-only")).toBe(true);
});

it("saves what it showed, once, and holds the key nowhere after", async () => {
  await open({ replaces: true });
  expect(press("Save")).toHaveProperty("disabled", true);
  type(`  ${KEY} `);
  expect(box()!.textContent).toContain("18 characters");
  const typed = field();
  let done!: (v: unknown) => void;
  save = () => new Promise(r => { done = r; });
  submit(); submit();
  box()!.querySelector<HTMLElement>(".dialog-x")!.click(); // it waits for the answer
  expect(box()).not.toBeNull();
  expect(saves()).toEqual([["key_ask_save", { ask: "a1", shown: { key: AGENT.key, preview: "p", replaces: true }, value: `  ${KEY} ` }]]);
  asks = [];
  done({ names: [AGENT.key], same: true, recorded: true });
  await vi.waitFor(() => expect(box()!.textContent).toContain("Saved on this Mac. Shop doesn't have it yet"));
  for (const words of ["A deploy builds and publishes Shop from its files as they are then", "That's the key Shop already had.", "Your clipboard may still hold the key."]) expect(box()!.textContent).toContain(words);
  expect(typed.value).toBe("");
  expect(view.waitingKeyAsks()).toEqual([]);
  // Its Keys list it, and say to deploy again with what a deploy publishes.
  const { workerKeys } = await import("./workerKeys");
  const keys = workerKeys("p", true)!;
  expect(keys.querySelector("li code")!.textContent).toBe(AGENT.key);
  expect(keys.querySelector('[role="status"]')!.textContent).toMatch(/^Deploy again to update the live Worker\. A deploy builds and publishes the app from its files as they are then/);
});

it("says when the agent wasn't told, and the ask can be answered again as it then is", async () => {
  await open();
  type(KEY);
  save = async () => { asks = [ask({ replaces: true })]; return { names: [AGENT.key], same: false, recorded: false }; };
  submit();
  await vi.waitFor(() => expect(box()!.textContent).toContain("couldn't record it, so the agent wasn't told."));
  expect(box()!.textContent).not.toContain("Saved on this Mac.");
  press("Close").click();
  view.openKeyAsk(view.waitingKeyAsks()[0], from);
  expect(box()!.textContent).toContain("Saving replaces it");
  type(KEY); submit();
  expect(saves()[1][1].shown.replaces).toBe(true);
});

it("a refused save keeps what was typed and shows what changed, or ends with the ask", async () => {
  await open();
  type(KEY);
  const refuse = (message: string, next: unknown[]) => { save = async () => { asks = next; throw { message }; }; submit(); return vi.waitFor(() => expect(box()!.querySelector('[role="alert"]')!.textContent).toBe(message)).then(() => vi.waitFor(() => expect(field().readOnly).toBe(false))); };
  await refuse("This changed while the box was open. Check it and save again.", [ask({ replaces: true })]);
  expect(field().value).toBe(KEY);
  expect(box()!.textContent).toContain("Saving replaces it");
  expect(press("Save").disabled).toBe(false);
  // What changed has focus and is its name: a second Return in the field would save it unread.
  const facts = document.activeElement!;
  expect(facts.contains(field())).toBe(false);
  const name = (facts.getAttribute("aria-labelledby") ?? "").split(" ").map(id => document.getElementById(id)?.textContent).join(" ");
  for (const words of ["This changed while the box was open.", "Saving replaces it", AGENT.key]) expect(name).toContain(words);
  // Nothing new to read: back to the field.
  await refuse("Couldn't save this Worker's keys to the Keychain.", [ask({ replaces: true })]);
  expect(document.activeElement).toBe(field());
  // Another app that reads the same is still another app.
  await refuse("This changed while the box was open. Check it and save again.", [ask({ replaces: true, preview: "p.2" })]);
  expect(document.activeElement).toBe(facts);
  await refuse("This request was already answered.", []);
  expect(press("Save").disabled && press("Not now").disabled).toBe(true);
  const typed = field();
  box()!.querySelector<HTMLElement>(".dialog-x")!.click();
  expect(typed.value).toBe("");
  expect(box()).toBeNull();
});

it("keeps a dropped key of several lines whole", async () => {
  await open();
  const pem = "-----BEGIN MADE UP-----\nzqxv\n-----END MADE UP-----";
  field().dispatchEvent(Object.assign(new Event("drop", { cancelable: true }), { dataTransfer: { getData: () => `${pem}\n` } }));
  submit();
  expect(saves()[0][1].value).toBe(pem);
});

it("names one app throughout, also when the ask's app changed while it was open", async () => {
  await open();
  type(KEY);
  asks = [ask({ app: "Till" })];
  save = async () => { throw { message: "This changed." }; };
  submit();
  await vi.waitFor(() => expect(box()!.textContent).toContain("New to Till"));
  expect(box()!.textContent).not.toContain("Shop");
});

it("saves nothing while the Keychain can't be read, asks it again on opening, and Not now still answers", async () => {
  await open({ replaces: null });
  box()!.querySelector<HTMLElement>(".dialog-x")!.click();
  asks = [ask()];
  view.openKeyAsk(view.waitingKeyAsks()[0], from);
  await vi.waitFor(() => expect(box()!.textContent).toContain("New to Shop"));
  box()!.querySelector<HTMLElement>(".dialog-x")!.click();
  await open({ replaces: null });
  type(KEY);
  expect(press("Save").disabled).toBe(true);
  expect(box()!.textContent).toContain("Couldn't read Shop's keys from the Keychain");
  asks = [];
  press("Not now").click();
  await vi.waitFor(() => expect(box()).toBeNull());
  expect(app.call).toHaveBeenCalledWith("key_ask_decline", { ask: "a1" });
  expect(saves()).toEqual([]);
});
