// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn() }));
vi.mock("../app", () => app);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
import { deployWithKeys, workerKeys } from "./workerKeys";
import { previewSection, type SiteState } from "./sitePreview";

const KEY = "sk_test_only-the-worker-reads-this";
let id = "", n = 0;
const draw = () => document.body.replaceChildren(workerKeys(id, true)!);
const settle = () => vi.waitFor(() => expect(button("Add a key")?.disabled ?? false).toBe(false));
const button = (name: string) => [...document.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent) === name);
const field = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
const type = (label: string, value: string) => { const f = field(label)!; f.value = value; f.dispatchEvent(new Event("input")); };
const submit = () => document.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
const rows = () => [...document.querySelectorAll(".worker-keys li code")].map(c => c.textContent);
function deferred<T>() { let resolve!: (v: T) => void, reject!: (e: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }

beforeEach(() => {
  id = `p${n++}`;
  app.render.mockImplementation(draw);
  app.call.mockImplementation(async () => ["OLD_KEY"]);
});
afterEach(() => { vi.clearAllMocks(); document.body.replaceChildren(); });

it("saves a pasted key once, empties the field and shows its name alone", async () => {
  draw(); await settle();
  expect(rows()).toEqual(["OLD_KEY"]);
  button("Add a key")!.click();
  expect(field("Key value")!.type).toBe("password");
  type("Key name", "API_KEY"); type("Key value", KEY);
  const typed = field("Key value")!;
  draw(); // a poll redraws the tab: what was typed stays
  expect(field("Key value")!.value).toBe(KEY);
  const saving = deferred<string[]>();
  app.call.mockImplementation(() => saving.promise);
  submit(); submit();
  expect(app.call.mock.calls.filter(([c]) => c === "worker_key_set")).toEqual([["worker_key_set", { id, name: "API_KEY", value: KEY }]]);
  expect(button("Saving…")!.disabled && button("Cancel")!.disabled && button("Remove OLD_KEY")!.disabled && typed.readOnly).toBe(true);
  saving.resolve(["API_KEY", "OLD_KEY"]);
  await vi.waitFor(() => expect(field("Key value")).toBeNull());
  expect(typed.value).toBe("");
  expect(rows()).toEqual(["API_KEY", "OLD_KEY"]);
  expect(document.body.innerHTML).not.toContain(KEY);
  expect(document.querySelector('[role="status"]')!.textContent).toContain("Deploy again to update the live Worker.");
});

it("says to deploy again until a deploy that had the change goes through", async () => {
  draw(); await settle();
  const waiting = () => document.querySelector('[role="status"]') !== null;
  const remove = async () => { app.call.mockResolvedValue(["OLD_KEY"]); button("Remove OLD_KEY")!.click(); await settle(); };
  const deploy = (answer: unknown) => { app.call.mockImplementation(async () => answer); return deployWithKeys(id).then(draw); };
  await remove();
  expect(waiting()).toBe(true);
  await deploy({ ok: false });
  expect(waiting()).toBe(true);
  // One made while a deploy is on its way may have missed it.
  const deploying = deferred<unknown>();
  app.call.mockImplementation(() => deploying.promise);
  const done = deployWithKeys(id);
  await remove();
  deploying.resolve({ ok: true });
  await done; draw();
  expect(waiting()).toBe(true);
  await deploy({ ok: true });
  expect(waiting()).toBe(false);
  // A new product's key is saved after its first deploy is refused; the next one has it.
  await remove();
  app.call.mockResolvedValue({ ok: true, project: id });
  await deployWithKeys("project", { name: "Sales", folder: "/code/shop/api" }); draw();
  expect(app.call).toHaveBeenLastCalledWith("site_deploy", { id: "project", product: { name: "Sales", folder: "/code/shop/api" } });
  expect(waiting()).toBe(false);
});

it("saves a pasted key of several lines as it is, until something else is typed over it", async () => {
  draw(); await settle();
  const saved = () => app.call.mock.calls.filter(([c]) => c === "worker_key_set").map(([, a]) => a.value);
  for (const retype of [false, true]) {
    button("Add a key")!.click();
    type("Key name", "PEM");
    const paste = Object.assign(new Event("paste", { cancelable: true }), { clipboardData: { getData: () => "-----BEGIN-----\nabc\n-----END-----\n" } });
    field("Key value")!.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true);
    draw();
    if (retype) type("Key value", "plain");
    submit();
    await vi.waitFor(() => expect(field("Key value")).toBeNull());
  }
  expect(saved()).toEqual(["-----BEGIN-----\nabc\n-----END-----", "plain"]);
});

it("keeps what was typed when a save is refused, and drops it on Cancel", async () => {
  draw(); await settle();
  button("Replace OLD_KEY")!.click();
  expect(field("Key name")!.value).toBe("OLD_KEY");
  type("Key value", KEY);
  app.call.mockRejectedValue({ kind: "failed", message: "Couldn't save this Worker's keys to the Keychain." });
  submit();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toBe("Couldn't save this Worker's keys to the Keychain."));
  const typed = field("Key value")!;
  expect(typed.value).toBe(KEY);
  button("Cancel")!.click();
  expect(typed.value).toBe("");
  expect(field("Key value")).toBeNull();
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

it("takes no name code can't read, and no empty key", async () => {
  draw(); await settle();
  button("Add a key")!.click();
  for (const [name, value, off] of [["MY-KEY", "x", true], ["1KEY", "x", true], ["API_KEY", " ", true], ["API_KEY", "x", false]] as const) {
    type("Key name", name); type("Key value", value);
    expect(button("Save key")!.disabled, name).toBe(off);
  }
});

it("removes a key, and leaves it listed when that fails", async () => {
  draw(); await settle();
  const removing = deferred<string[]>();
  app.call.mockImplementation(() => removing.promise);
  button("Remove OLD_KEY")!.click();
  expect(app.call).toHaveBeenLastCalledWith("worker_key_remove", { id, name: "OLD_KEY" });
  expect(button("Add a key")!.disabled).toBe(true);
  removing.reject({ message: "Couldn't write the log of key changes, so nothing was changed." });
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
  expect(rows()).toEqual(["OLD_KEY"]);
  app.call.mockResolvedValue([]);
  button("Remove OLD_KEY")!.click();
  await vi.waitFor(() => expect(rows()).toEqual([]));
});

it("says when the keys can't be read, and reads them again", async () => {
  app.call.mockRejectedValue({ message: "Couldn't read this Worker's keys from the Keychain." });
  draw();
  await vi.waitFor(() => expect(button("Try again")).toBeDefined());
  expect(button("Add a key")!.disabled).toBe(true);
  app.call.mockResolvedValue(["OLD_KEY"]);
  button("Try again")!.click();
  await vi.waitFor(() => expect(rows()).toEqual(["OLD_KEY"]));
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

it("still lists saved keys where no Worker deploys now, so they can be removed", async () => {
  const show = (names: string[]) => {
    id = `q${n++}`;
    app.call.mockResolvedValue(names);
    app.render.mockImplementation(() => document.body.replaceChildren(...[workerKeys(id, false, false)].filter(k => k !== null)));
    app.render();
    return vi.waitFor(() => expect(app.call).toHaveBeenCalledWith("worker_keys", { id })).then(() => new Promise(r => setTimeout(r)));
  };
  await show([]);
  expect(document.querySelector(".worker-keys")).toBeNull();
  await show(["OLD_KEY"]);
  expect(button("Remove OLD_KEY")).toBeDefined();
});

it("shows Keys only for a preview that deploys as a Worker", () => {
  app.render.mockImplementation(() => {});
  const keys = (over: Partial<SiteState>) => !!previewSection({ loading: false, busy: null, value: { local: true, site: "public", live: null, ...over } }, vi.fn(), vi.fn(), null, vi.fn(), vi.fn(), undefined, "Preview", id)!.querySelector(".worker-keys");
  expect(keys({ worker: "wrangler.jsonc" })).toBe(true);
  expect(keys({})).toBe(false);
  expect(keys({ without_worker: "wrangler.jsonc" })).toBe(false);
});
