// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { askIn } from "../readingLogic";
import type { ChatEvent } from "../thread";

vi.mock("../app", () => ({ call: vi.fn(async () => null), render: vi.fn(), state: { role: "host", projects: [], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } }));

it("marks an ask only the host sees, and shows its words without the mark", async () => {
  const { chat } = await import("../chat");
  const { readingCard } = await import("./readingCard");
  const sent = (id: string, text: string): ChatEvent => ({ type: "sent", id, at: 1, text, to: "p", label: "AD" });
  const events = [sent("i1", '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nBook it'), sent("q1", "<!-- yoke:imessage quoted Private. -->\nGo on"), sent("m1", "Ship it")];
  chat.threads.set("p", events);
  const asks = (a: string, b: string) => {
    const card = { message: "r", at: 2, bead: "t-1", a: askIn(events, a), b: askIn(events, b), held: false, owner: null, answer: null, closed: null };
    const view = readingCard({ id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } } as never, card as never, "AD", () => {});
    return [...view.querySelectorAll<HTMLElement>(".reading-ask")].map((el) => ["hostOnly" in el.dataset, el.querySelector(".reading-words")!.textContent]);
  };
  expect(asks("i1", "m1")).toEqual([[true, "Book it"], [false, "Ship it"]]);
  expect(asks("q1", "m1")[0]).toEqual([true, "Go on"]);
});
