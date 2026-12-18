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

/** The board with `beads[0]` open, `bead_show` answering from `show` and `bead_write` from `write`. */
async function openWith(write: () => Promise<string>, show: (n: number) => Promise<unknown>, tell = vi.fn(async () => true)) {
  let shows = 0;
  const call = vi.fn(async (cmd: string) => {
    if (cmd === "beads_list") return beads;
    if (cmd === "bead_write") return write();
    if (cmd === "bead_show") return show(++shows);
    return null;
  });
  const el = boardView({ ...room, folder: "/work" }, call as never, false, tell);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead(beads[0].id);
  await vi.waitFor(() => expect(el.querySelector(".drawer .comment-box")).not.toBeNull());
  const post = async (words: string) => {
    const box = el.querySelector<HTMLTextAreaElement>(".drawer .comment-box textarea")!;
    box.value = words;
    box.dispatchEvent(new Event("input"));
    el.querySelector<HTMLFormElement>(".drawer .comment-box")!.requestSubmit();
  };
  const shown = () => [...el.querySelectorAll(".drawer .comment .text")].map((n) => n.textContent);
  const button = () => el.querySelector(".drawer .comment-box button.post")?.textContent;
  return { el, post, shown, button, call };
}

const first = { author: "AD", text: "Filed from the Yoke chat.", created_at: "2026-12-11T07:55:00Z" };

it("shows a posted comment on the task at once, while the Concierge hears of it and before bd's next read lists it", async () => {
  // bd took the comment, but reading the task back is slow and then gives a copy from before it.
  let stale!: () => void;
  const { post, shown, button, el } = await openWith(
    async () => "Me",
    async (n) => (n === 1 ? { bead: beads[0], comments: [first] } : new Promise((done) => (stale = () => done({ bead: beads[0], comments: [first] })))),
    vi.fn(() => new Promise<boolean>(() => {})),
  );
  await post("Approved, go ahead.");
  await vi.waitFor(() => expect(shown()).toEqual(["Approved, go ahead.", "Filed from the Yoke chat."]));
  expect(button()).toBe("Post");
  expect(el.querySelector<HTMLTextAreaElement>(".drawer .comment-box textarea")!.value).toBe("");
  expect(el.querySelector(".drawer .comment-box")?.previousElementSibling?.textContent).toBe("Comments (2)");
  stale();
  await new Promise((r) => setTimeout(r, 0));
  expect(shown(), "a read from before the write doesn't take it away").toEqual(["Approved, go ahead.", "Filed from the Yoke chat."]);
});

it("keeps a posted comment on the task when reading it back fails", async () => {
  const { post, shown, button } = await openWith(
    async () => "Me",
    async (n) => (n === 1 ? { bead: beads[0], comments: [first] } : Promise.reject({ kind: "timeout", message: "bd show took too long" })),
  );
  await post("Approved, go ahead.");
  await vi.waitFor(() => expect(button()).toBe("Post"));
  expect(shown()).toEqual(["Approved, go ahead.", "Filed from the Yoke chat."]);
});

it("shows bd's copy of a posted comment once bd lists it, not a second one", async () => {
  const mine = { author: "Me", text: "Approved, go ahead.", created_at: "2026-12-18T05:34:00Z" };
  const { post, shown } = await openWith(
    async () => "Me",
    async (n) => ({ bead: beads[0], comments: n === 1 ? [first] : [first, mine] }),
  );
  await post("Approved, go ahead.");
  await vi.waitFor(() => expect(shown()).toEqual(["Approved, go ahead.", "Filed from the Yoke chat."]));
});

it("keeps the draft and adds nothing when bd refuses the comment", async () => {
  const { post, shown, button, el } = await openWith(
    () => Promise.reject({ kind: "failed", message: "bd comment: database is locked" }),
    async () => ({ bead: beads[0], comments: [first] }),
  );
  await post("Approved, go ahead.");
  await vi.waitFor(() => expect(button()).toBe("Post"));
  expect(shown()).toEqual(["Filed from the Yoke chat."]);
  expect(el.querySelector<HTMLTextAreaElement>(".drawer .comment-box textarea")!.value).toBe("Approved, go ahead.");
});
