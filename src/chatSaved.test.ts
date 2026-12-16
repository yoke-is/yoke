// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn(), render: vi.fn(), state: { projects: [{ id: "p", kitchen: { host: "local" } }], role: "host", selected: null, mode: { kind: "view" }, view: "chat" } }));
vi.mock("./app", () => app);

const { chat, loadThreads, record, savedThread } = await import("./chat");

it("the first load is the saved copy; a line only shown on screen isn't in it", async () => {
  const history = [{ type: "sent", id: "s1", at: 1, text: "hi", to: "p", label: "AD" }];
  app.call.mockImplementation((async (cmd: string) => {
    if (cmd === "chat_history") return history;
    if (cmd === "chat_record") throw { kind: "failed", message: "disk full" };
    return null;
  }) as never);
  await loadThreads([{ id: "p" } as never]);
  expect(savedThread("p")).toEqual(history);
  await record({ id: "p" } as never, { type: "bot", id: "b1", at: 2, alias: "x", role: "bot", from: "x", text: "shown, never saved" });
  expect(chat.threads.get("p")).toHaveLength(2);
  expect(savedThread("p")).toEqual(history);
});

it("a line the backend confirms it saved joins the saved copy at once, before the next poll", async () => {
  app.call.mockImplementation((async (cmd: string) => (cmd === "chat_history" ? [] : cmd === "chat_record" ? null : null)) as never);
  await loadThreads([{ id: "q" } as never]);
  const line = { type: "bot" as const, id: "b2", at: 3, alias: "x", role: "bot" as const, from: "x", text: "saved now" };
  await record({ id: "q" } as never, line);
  expect(savedThread("q")).toEqual([line]);
});
