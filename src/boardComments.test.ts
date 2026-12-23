// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { room, beads } from "./boardTestFixtures";
afterEach(() => stopBoard());
it("shows the task's comments in its discussion, oldest first, without mutating the response", async () => {
  const comments = [
    { author: "Last", text: "Newest comment", created_at: "2026-12-13T09:00:00Z" },
    { author: "First", text: "Older comment", created_at: "2026-12-12T09:00:00Z" },
  ];
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? beads : { bead: beads[0], comments });
  const el = boardView({ ...room, folder: "/work" }, call as never, false);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead(beads[0].id);
  await vi.waitFor(() => expect(el.querySelector(".drawer .card-discussion h3")?.textContent).toBe("Discussion (2)"));
  expect([...el.querySelectorAll(".drawer .card-comment .text")].map((n) => n.textContent)).toEqual(["Older comment", "Newest comment"]);
  expect(comments[0].text).toBe("Newest comment");
});

it("draws a task alone in backticks as its pill in a comment, and keeps a command as code", async () => {
  const comments = [{ author: "AD", text: "Waits on `demo-1`, then task-1. Run `bd show demo-1`.", created_at: "2026-12-13T09:00:00Z" }];
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? beads : { bead: beads[0], comments });
  const el = boardView({ ...room, folder: "/work" }, call as never, false);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead(beads[0].id);
  await vi.waitFor(() => expect(el.querySelector(".drawer .card-comment .text")).not.toBeNull());
  const text = el.querySelector(".drawer .card-comment .text")!;
  expect([...text.querySelectorAll(".pill-id")].map((p) => p.textContent)).toEqual(["task-1", "task-1"]);
  expect([...text.querySelectorAll("code")].map((c) => c.textContent)).toEqual(["bd show demo-1"]);
});

/** The board with a blocked `beads[0]` that needs the person open, `bead_show` answering from
 *  `show` and `bead_write` from `write`; `approve` posts its one-click comment. */
async function openWith(write: () => Promise<string>, show: (n: number) => Promise<unknown>, tell = vi.fn(async () => true)) {
  let shows = 0;
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "beads_list") return [blocked];
    if (cmd === "bead_write") return write();
    if (cmd === "bead_show") return show(++shows);
    return null;
  });
  const el = boardView({ ...room, folder: "/work" }, call as never, false, tell);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead(blocked.id);
  await vi.waitFor(() => expect(el.querySelector(".drawer .unblock button.approve")).not.toBeNull());
  const approve = () => el.querySelector<HTMLButtonElement>(".drawer .unblock button.approve")!.click();
  const shown = () => [...el.querySelectorAll(".drawer .card-comment .text")].map((n) => n.textContent);
  const posting = () => el.querySelector<HTMLButtonElement>(".drawer .unblock button.approve")?.disabled;
  return { el, approve, shown, posting, call };
}

const blocked = { ...beads[0], status: "blocked", labels: ["needs-you"] };
const first = { author: "AD", text: "Unblock: approve the staging deploy.", created_at: "2026-12-11T07:55:00Z" };

it("shows a posted comment on the task at once, while the Concierge hears of it and before bd's next read lists it", async () => {
  // bd took the comment, but reading the task back is slow and then gives a copy from before it.
  let stale!: () => void;
  const { approve, shown, el } = await openWith(
    async () => "Me",
    async (n) => (n === 1 ? { bead: blocked, comments: [first] } : new Promise((done) => (stale = () => done({ bead: blocked, comments: [first] })))),
    vi.fn(() => new Promise<boolean>(() => {})),
  );
  approve();
  await vi.waitFor(() => expect(shown()).toEqual(["Unblock: approve the staging deploy.", "Approved. Go ahead."]));
  expect(el.querySelector(".drawer .card-discussion h3")?.textContent).toBe("Discussion (2)");
  stale();
  await new Promise((r) => setTimeout(r, 0));
  expect(shown(), "a read from before the write doesn't take it away").toEqual(["Unblock: approve the staging deploy.", "Approved. Go ahead."]);
});

it("keeps a posted comment on the task when reading it back fails", async () => {
  const { approve, shown } = await openWith(
    async () => "Me",
    async (n) => (n === 1 ? { bead: blocked, comments: [first] } : Promise.reject({ kind: "timeout", message: "bd show took too long" })),
  );
  approve();
  await vi.waitFor(() => expect(shown()).toEqual(["Unblock: approve the staging deploy.", "Approved. Go ahead."]));
});

it("shows bd's copy of a posted comment once bd lists it, not a second one", async () => {
  const mine = { author: "Me", text: "Approved. Go ahead.", created_at: "2026-12-18T05:34:00Z" };
  const { approve, shown } = await openWith(
    async () => "Me",
    async (n) => ({ bead: blocked, comments: n === 1 ? [first] : [first, mine] }),
  );
  approve();
  await vi.waitFor(() => expect(shown()).toEqual(["Unblock: approve the staging deploy.", "Approved. Go ahead."]));
});

it("adds nothing when bd refuses the comment", async () => {
  const { approve, shown, posting, call } = await openWith(
    () => Promise.reject({ kind: "failed", message: "bd comment: database is locked" }),
    async () => ({ bead: blocked, comments: [first] }),
  );
  approve();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", expect.anything()));
  await vi.waitFor(() => expect(posting()).toBe(false));
  expect(shown()).toEqual(["Unblock: approve the staging deploy."]);
});
