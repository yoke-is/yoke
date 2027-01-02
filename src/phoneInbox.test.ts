import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PhoneInboxEntry, PhoneInboxItem } from "./phoneInboxLogic";

const world = vi.hoisted(() => ({ rows: [] as PhoneInboxEntry[], on: null as ((event: { payload: unknown }) => void) | null, read: vi.fn(async () => {}) }));
const app = vi.hoisted(() => ({ state: { role: "host" }, call: vi.fn(async (_name: string, _args: unknown) => {}) }));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: async (_name: string, on: (event: { payload: unknown }) => void) => { world.on = on; return () => {}; } }));
vi.mock("./components/inboxView", () => ({ phoneInboxEntries: () => world.rows }));
vi.mock("./phoneInboxActions", () => ({ rememberPhoneInbox: vi.fn(), restorePhoneInbox: (id: string) => world.rows.find((r) => r.id === id), forgetPhoneInbox: vi.fn(), releasePhoneInbox: vi.fn() }));

beforeEach(() => {
  vi.resetModules(); app.call.mockClear(); world.read.mockClear();
  const entry: PhoneInboxEntry = { id: "task", project: "Project", section: "Tasks", title: "Read", body: "Full text", actions: [{ id: "read", label: "Read", run: world.read }, { id: "comment", label: "Comment", text: true, run: async () => {} }] };
  entry.refresh = () => entry; world.rows = [entry];
});
afterEach(() => vi.restoreAllMocks());
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const emit = (payload: unknown) => world.on!({ payload });
function latest(): PhoneInboxItem {
  const calls = app.call.mock.calls.filter(([name]) => name === "phone_inbox_publish");
  return (calls.at(-1)![1] as { items: PhoneInboxItem[] }).items[0];
}
async function opened() {
  await (await import("./phoneInbox")).startPhoneInbox();
  emit({ kind: "refresh" }); await flush();
  emit({ kind: "action", id: "open", item: "task", revision: latest().revision, action: "open", view: "phone" }); await flush();
  expect(latest().views).toEqual(["phone"]);
}

it("renews a live read without recording a command result", async () => {
  await opened();
  const now = Date.now(); vi.spyOn(Date, "now").mockReturnValue(now + 80_000);
  emit({ kind: "renew", item: "task", view: "phone" }); await flush();
  vi.spyOn(Date, "now").mockReturnValue(now + 100_000);
  emit({ kind: "refresh" }); await flush();
  expect(latest().views).toEqual(["phone"]);
  expect(world.read).toHaveBeenCalledTimes(1);
  expect(app.call.mock.calls.filter(([name]) => name === "phone_inbox_result").map(([, arg]) => (arg as { id: string }).id)).toEqual(["open"]);
});

it("publishes an expired view for client recovery without starting a second read", async () => {
  await opened();
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 100_000);
  emit({ kind: "renew", item: "task", view: "phone" }); await flush();
  expect(latest().views).toEqual([]);
  expect(world.read).toHaveBeenCalledTimes(1);
  emit({ kind: "action", id: "reopen", item: "task", revision: latest().revision, action: "open", view: "phone" }); await flush();
  expect(latest().views).toEqual(["phone"]);
  expect(world.read).toHaveBeenCalledTimes(2);
});
