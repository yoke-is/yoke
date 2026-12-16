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

it("shows a posted comment even while a poll's slower read of the task is still out, and that read can't take it away", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const before = { author: "ops", text: "Earlier", created_at: "2026-12-12T09:00:00Z" };
    const posted = { author: "me", text: "Just posted", created_at: "2026-12-13T09:00:00Z" };
    let thread = [before];
    let pollRead: ((d: unknown) => void) | null = null;
    let shows = 0;
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "beads_list") return beads;
      if (cmd === "bead_write") { thread = [before, posted]; return "me"; }
      if (cmd === "bead_show") {
        shows += 1;
        // The first poll's read is slow: it answers with the thread as it was when it started.
        if (shows === 2) { const old = { bead: beads[0], comments: [before] }; return new Promise((r) => { pollRead = () => r(old); }); }
        return { bead: beads[0], comments: thread };
      }
      return true;
    });
    const el = boardView({ ...room, folder: "/work" }, call as never, false);
    document.body.append(el);
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    await openBead(beads[0].id);
    await vi.advanceTimersByTimeAsync(4001);
    await vi.waitFor(() => expect(pollRead).not.toBeNull());
    // Another poll while that read is out doesn't start a second one.
    await vi.advanceTimersByTimeAsync(4001);
    expect(shows).toBe(2);
    const box = el.querySelector<HTMLTextAreaElement>(".drawer .comment-box textarea")!;
    box.value = "Just posted";
    box.dispatchEvent(new Event("input"));
    el.querySelector<HTMLFormElement>(".drawer .comment-box")!.requestSubmit();
    await vi.waitFor(() => expect(el.querySelector(".drawer")?.textContent).toContain("Just posted"));
    pollRead!(null);
    await vi.advanceTimersByTimeAsync(10);
    expect(el.querySelector(".drawer")?.textContent).toContain("Just posted");
  } finally {
    vi.useRealTimers();
    document.body.replaceChildren();
  }
});
