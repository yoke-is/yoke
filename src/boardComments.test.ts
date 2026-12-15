// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { newestComments } from "./boardLogic";
import { room, beads } from "./boardTestFixtures";
afterEach(() => stopBoard());
it("keeps the composer with Comments and shows the latest comment first without mutating the response", async () => {
  const comments = [
    { author: "First", text: "Older comment", created_at: "2026-12-12T09:00:00Z" },
    { author: "Last", text: "Newest comment", created_at: "2026-12-13T09:00:00Z" },
  ];
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? beads : { bead: beads[0], comments });
  const el = boardView({ ...room, folder: "/work" }, call as never, false);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead(beads[0].id);
  expect(el.querySelector(".drawer .comment-box")?.previousElementSibling?.textContent).toBe("Comments (2)");
  expect([...el.querySelectorAll(".comment .text")].map((n) => n.textContent)).toEqual(["Newest comment", "Older comment"]);
  expect(comments[0].text).toBe("Older comment");
});

it("orders dated comments independently of arrival order and keeps undated entries stable", () => {
  const comments = [
    { author: "A", text: "new", created_at: "2026-12-13T12:00:00Z" },
    { author: "A", text: "undated first", created_at: null },
    { author: "A", text: "old", created_at: "2026-12-12T12:00:00Z" },
    { author: "A", text: "undated last", created_at: null },
  ];
  expect(newestComments(comments).map(c => c.text)).toEqual(["undated last", "undated first", "new", "old"]);
  expect(comments[0].text).toBe("new");
});
