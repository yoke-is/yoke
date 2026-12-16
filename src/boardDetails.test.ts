// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, POLL_MS, stopBoard } from "./board";
import { type Bead } from "./boardLogic";
import { room, beads, hostBoard as setup, hostTask as task, hostCard as card, hostDrawer as drawer } from "./boardTestFixtures";

afterEach(() => stopBoard());

describe("unblock dependency button labels", () => {
  it.each(["task", "epic"])("shows the %s alias and opens its canonical bead id", async (kind) => {
    const blocker = { ...beads[0], id: "demo-2", issue_type: kind };
    const task = { ...beads[0], dependencies: [{ depends_on_id: blocker.id, type: "blocks" }] };
    const call = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "beads_list") return [task, blocker];
      if (cmd === "bead_show") return { bead: args!.bead === blocker.id ? blocker : task, comments: [] };
      throw new Error(cmd);
    });
    const el = boardView({ ...room, folder: "/work" }, call as never, false);
    await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-1"]')).not.toBeNull());
    await openBead(task.id);
    const open = el.querySelector<HTMLButtonElement>(".unblock-actions button")!;
    expect(open.textContent).toBe(`Open ${kind}-2`);
    open.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_show", { id: "r1", bead: "demo-2" }));
    await vi.waitFor(() => expect(el.querySelector(".drawer-head .chip")?.querySelector(".pill-id")?.textContent).toBe(`${kind}-2`));
  });
});

describe("a card's chat button", () => {
  it("sits beside Close and starts a chat message about the card", async () => {
    const refer = vi.fn();
    const el = boardView(room, vi.fn(async () => beads) as never, true, undefined, undefined, { mentions: () => [], show: vi.fn(), refer });
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
    await openBead("demo-1");
    const head = el.querySelector(".drawer .drawer-head")!;
    const talk = head.querySelector<HTMLButtonElement>("button.refer")!;
    expect(talk.getAttribute("aria-label")).toBe("Write about this in the chat");
    expect(talk.nextElementSibling?.matches("button.close")).toBe(true);
    talk.click();
    expect(refer).toHaveBeenCalledWith("demo-1");
  });

  it("isn't drawn when there's no chat to write in", async () => {
    const el = boardView(room, vi.fn(async () => beads) as never, true);
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
    await openBead("demo-1");
    expect(el.querySelector(".drawer button.close")).not.toBeNull();
    expect(el.querySelector(".drawer button.refer")).toBeNull();
  });
});

describe("the host's card panel and moves", () => {
  afterEach(() => document.body.replaceChildren());

  it("renames the bead from the panel's title and leaves its description alone", async () => {
    const { el, writes } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const title = drawer(el)!.querySelector<HTMLTextAreaElement>(".title-edit")!;
    title.value = "Card detail panel";
    title.dispatchEvent(new Event("blur"));
    await vi.waitFor(() => expect(writes).toEqual([{ kind: "title", title: "Card detail panel" }]));
    await vi.waitFor(() => expect(card(el).textContent).toContain("Card detail panel"));
    expect(drawer(el)!.querySelector(".desc")?.textContent).toBe("Brand blue.");
  });

  it("doesn't save a half-typed title when a re-render takes the field away", async () => {
    const { el, writes } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const title = drawer(el)!.querySelector<HTMLTextAreaElement>(".title-edit")!;
    title.value = "Card det";
    title.remove();
    title.dispatchEvent(new Event("blur"));
    await new Promise((r) => setTimeout(r, 20));
    expect(writes).toEqual([]);
  });

  it("posts a comment on the bead, sends it to the Concierge, and shows an agent's reply on the next poll", async () => {
    const { el, writes, tell, comments } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const box = drawer(el)!.querySelector<HTMLTextAreaElement>("textarea[name=comment]")!;
    box.value = "Make the comment box sticky.";
    box.dispatchEvent(new Event("input"));
    drawer(el)!.querySelector("form.comment-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(drawer(el)!.textContent).toContain("Make the comment box sticky."));
    expect(writes).toEqual([{ kind: "comment", text: "Make the comment box sticky." }]);
    expect(tell).toHaveBeenCalledTimes(1);
    expect(tell.mock.calls[0][0]).toMatch(/DROdio commented on yoke-5si\.6 .*Make the comment box sticky\..*bd comment yoke-5si\.6/s);
    comments.push({ author: "cook-1", text: "On it.", created_at: null });
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(drawer(el)!.textContent).toContain("On it."));
  });

  it("says why a blocked card is blocked and how to unblock it, with a red needs-you dot and a one-click Approve", async () => {
    const { el, writes, tell, comments } = setup("blocked", { labels: ["needs-you"] });
    comments.push({ author: "ops", text: "Unblock: approve the staging deploy.", created_at: null });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".unblock")).not.toBeNull());
    const section = drawer(el)!.querySelector<HTMLElement>(".unblock")!;
    expect(drawer(el)!.querySelector<HTMLElement>(".drawer-head .chip")!.style.getPropertyValue("--dot")).toBe("var(--bad, #a61b1b)");
    expect(section.querySelector("h3")?.textContent).toBe("Needs you");
    expect(section.textContent).toContain("approve the staging deploy.");
    // It sits above the description.
    expect(section.compareDocumentPosition(drawer(el)!.querySelector(".desc")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const box = drawer(el)!.querySelector<HTMLTextAreaElement>("textarea[name=comment]")!;
    box.value = "half-typed";
    box.dispatchEvent(new Event("input"));
    section.querySelector<HTMLButtonElement>("button.approve")!.click();
    await vi.waitFor(() => expect(writes).toEqual([{ kind: "comment", text: "Approved. Go ahead." }]));
    await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(drawer(el)!.querySelector<HTMLTextAreaElement>("textarea[name=comment]")!.value).toBe("half-typed"));
  });

  it("gives an open card that only needs you the same instructions and Approve, headed Needs you", async () => {
    const { el, writes, comments } = setup("open", { labels: ["needs-you"] });
    comments.push({ author: "ops", text: "Unblock: approve the staging deploy.", created_at: null });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".unblock")).not.toBeNull());
    const section = drawer(el)!.querySelector<HTMLElement>(".unblock")!;
    expect(section.classList.contains("needs-you")).toBe(true);
    expect(section.querySelector("h3")!.textContent).toBe("Needs you");
    expect(section.querySelector(".why")).toBeNull();
    expect(drawer(el)!.querySelector<HTMLElement>(".drawer-head .chip")!.style.getPropertyValue("--dot")).toBe("var(--bad, #a61b1b)");
    section.querySelector<HTMLButtonElement>("button.approve")!.click();
    await vi.waitFor(() => expect(writes).toEqual([{ kind: "comment", text: "Approved. Go ahead." }]));
  });

  it("draws code in the description, the Needs you box and comments as chat does: a code chip with a copy button", async () => {
    const description = "Run `npm test` first.\n\n```sh\ncargo fmt --check\n```\nThen ship.";
    const { el, comments } = setup("open", { labels: ["needs-you"], description });
    comments.push({ author: "ops", text: "Unblock: run `gh auth login` on the Mac.", created_at: null });
    comments.push({ author: "AD", text: "Fixed with `bd close yoke-9`.", created_at: null });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".unblock")).not.toBeNull());
    const chips = (sel: string) => [...drawer(el)!.querySelectorAll(`${sel} .code-chip`)].map((c) => [c.querySelector("code")!.textContent, !!c.querySelector("button.code-copy")]);
    expect(chips(".unblock .how")).toEqual([["gh auth login", true]]);
    expect(chips(".desc")).toEqual([["npm test", true]]);
    const block = drawer(el)!.querySelector(".desc .code-block")!;
    expect([block.querySelector("pre")!.textContent, !!block.querySelector("button.code-copy")]).toEqual(["cargo fmt --check", true]);
    expect(drawer(el)!.querySelector(".desc")!.textContent).toContain("Then ship.");
    expect(drawer(el)!.querySelector(".desc")!.textContent).not.toContain("`");
    expect(chips(".comment")).toContainEqual(["bd close yoke-9", true]);
  });

  it("links a card waiting on another task to that task", async () => {
    const other = { ...task, id: "yoke-5si.7", title: "Other", status: "open" } as Bead;
    const { el } = setup("open", { dependencies: [{ depends_on_id: "yoke-5si.7", type: "blocks" }] }, [other]);
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".unblock")).not.toBeNull());
    expect(drawer(el)!.querySelector(".unblock")!.textContent).toContain("Finish task-5si.7 P1,");
    const open = [...drawer(el)!.querySelectorAll<HTMLButtonElement>(".unblock-actions button")].find((b) => b.textContent === "Open task-5si.7")!;
    open.click();
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".drawer-head .chip")!.querySelector(".pill-id")?.textContent).toBe("task-5si.7"));
  });

  it("posts a comment sent while a rename is still saving", async () => {
    const { el, call, writes } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const real = call.getMockImplementation()!;
    let finish!: () => void;
    // The title write holds until `finish`.
    call.mockImplementation(((cmd: string, args?: Record<string, unknown>) =>
      cmd === "bead_write" && (args!.write as { kind: string }).kind === "title" ? new Promise((r) => (finish = () => r(real(cmd, args)))) : real(cmd, args)) as typeof real);
    const title = drawer(el)!.querySelector<HTMLTextAreaElement>(".title-edit")!;
    title.value = "Card detail panel";
    title.dispatchEvent(new Event("blur"));
    const box = drawer(el)!.querySelector<HTMLTextAreaElement>("textarea[name=comment]")!;
    box.value = "And make it sticky.";
    box.dispatchEvent(new Event("input"));
    drawer(el)!.querySelector("form.comment-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(writes).toContainEqual({ kind: "comment", text: "And make it sticky." }));
    finish();
    await vi.waitFor(() => expect(writes).toContainEqual({ kind: "title", title: "Card detail panel" }));
  });

  it("shows Size as an unfilled pill outlined in black, the priority pill's shape", async () => {
    const { el } = setup("open", { labels: ["size:S"] });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector("dl")).not.toBeNull());
    const size = [...drawer(el)!.querySelectorAll("dt")].find((dt) => dt.textContent === "Size")!.nextElementSibling!;
    const pill = size.querySelector<HTMLElement>(".size-pill")!;
    expect([pill.textContent, pill.title]).toEqual(["S", "Size S: up to a day"]);
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(`${__dirname}/board.css`, "utf8");
    // One rule gives both pills their shape; the size's own rule only outlines it.
    expect(css).toMatch(/\.board-view \.prio, \.bead-pill \.prio, \.board-view \.size-pill \{[^}]*border-radius: var\(--radius-chip\)/);
    expect(css).toMatch(/\.board-view \.size-pill \{[^}]*background: transparent; border: 1px solid var\(--ink, #15140F\)/);
  });

  it("shows Size on its own row and each other label as a chip that filters the board until cleared", async () => {
    const other = { ...task, id: "yoke-9", title: "Site copy", labels: ["site"] };
    const { el } = setup("open", { labels: ["size:S", "ui", "needs-you"] }, [other]);
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".label-chip")).not.toBeNull());
    const rows = [...drawer(el)!.querySelectorAll("dt")].map((dt) => [dt.textContent, dt.nextElementSibling!.textContent]);
    expect(rows).toContainEqual(["Size", "S"]);
    const chips = [...drawer(el)!.querySelectorAll<HTMLButtonElement>("button.label-chip")];
    expect(chips.map((c) => c.textContent)).toEqual(["ui", "needs-you"]);
    expect(el.querySelector(".board-filter")).toBeNull();

    chips[0].click();
    await vi.waitFor(() => expect(drawer(el)).toBeNull());
    const shown = () => [...el.querySelectorAll<HTMLElement>(".lanes .card")].map((c) => c.dataset.bead);
    expect(shown()).toEqual(["yoke-5si.6"]);
    expect(el.querySelector(".board-filter")?.textContent).toContain("ui");

    el.querySelector<HTMLButtonElement>(".board-filter button.clear")!.click();
    expect(el.querySelector(".board-filter")).toBeNull();
    expect(shown().sort()).toEqual(["yoke-5si.6", "yoke-9"]);
  });
});

it("keeps the current task and comment draft when its header pill is activated", async () => {
  const { el, call } = setup();
  await vi.waitFor(() => expect(card(el)).not.toBeNull());
  await openBead("yoke-5si.6");
  const comment = el.querySelector<HTMLTextAreaElement>('textarea[name="comment"]')!;
  comment.value = "Unsent comment";
  comment.dispatchEvent(new Event("input"));
  const reads = call.mock.calls.filter(([cmd]) => cmd === "bead_show").length;
  el.querySelector<HTMLButtonElement>(".drawer-head .pill-open")!.click();
  expect(call.mock.calls.filter(([cmd]) => cmd === "bead_show")).toHaveLength(reads);
  expect(document.activeElement).toBe(el.querySelector(".title-edit"));
  expect(el.querySelector<HTMLTextAreaElement>('textarea[name="comment"]')?.value).toBe("Unsent comment");
  document.body.replaceChildren();
});

it("focuses a guest's read-only task title from the header pill", async () => {
  const el = boardView(room, vi.fn(async () => beads) as never, true);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  await openBead("demo-1");
  el.querySelector<HTMLButtonElement>(".drawer-head .pill-open")!.click();
  expect(document.activeElement).toBe(el.querySelector(".drawer h2"));
  document.body.replaceChildren();
});

it("focuses the current loading or error status of a task the list doesn't hold, without re-fetching from the header", async () => {
  let fail!: (error: unknown) => void;
  const detail = new Promise((_, reject) => { fail = reject; });
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? beads : detail);
  const el = boardView({ ...room, folder: "/work" }, call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  const opening = openBead("demo-404");
  await vi.waitFor(() => expect(el.querySelector(".drawer .muted")?.textContent).toBe("Loading…"));
  el.querySelector<HTMLButtonElement>(".drawer-head .pill-open")!.click();
  expect(document.activeElement).toBe(el.querySelector(".drawer .muted"));
  fail({ kind: "failed", message: "offline" }); await opening;
  await vi.waitFor(() => expect(el.querySelector(".drawer .error")?.textContent).toBe("offline"));
  el.querySelector<HTMLButtonElement>(".drawer-head .pill-open")!.click();
  expect(document.activeElement).toBe(el.querySelector(".drawer .error"));
  expect(call.mock.calls.filter(([cmd]) => cmd === "bead_show")).toHaveLength(1);
  document.body.replaceChildren();
});

it("draws a task the list holds while bd is slow to show it, and keeps it when the show fails", async () => {
  let fail!: (error: unknown) => void;
  const detail = new Promise((_, reject) => { fail = reject; });
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? beads : detail);
  const el = boardView({ ...room, folder: "/work" }, call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  const title = beads.find((b: { id: string }) => b.id === "demo-1")!.title;
  const opening = openBead("demo-1");
  await vi.waitFor(() => expect(el.querySelector(".drawer .task-missing")?.textContent).toBe("Loading comments…"));
  expect(el.querySelector<HTMLInputElement>(".drawer .title-edit")?.value ?? el.querySelector(".drawer h2")?.textContent).toBe(title);
  fail({ kind: "timeout", message: "timed out: /opt/homebrew/bin/bd: timed out after 180s" }); await opening;
  await vi.waitFor(() => expect(el.querySelector(".drawer .task-missing")?.textContent).toBe("Couldn't load this task's comments just now. Trying again."));
  expect(el.querySelector(".drawer .error")).toBeNull();
  expect(el.querySelector<HTMLInputElement>(".drawer .title-edit")?.value ?? el.querySelector(".drawer h2")?.textContent).toBe(title);
  document.body.replaceChildren();
});

it("tries the open task again at each poll, even while the list read fails too, and shows it once bd answers", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    let slow = true;
    let shows = 0;
    const timeout = { kind: "timeout", message: "timed out: bd: timed out after 180s" };
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "beads_list") { if (shows > 0 && slow) throw timeout; return beads; }
      if (cmd === "bead_show") { shows += 1; if (slow) throw timeout; return { bead: beads[0], comments: [{ author: "ops", text: "Read at last.", created_at: null }] }; }
      return null;
    });
    const el = boardView({ ...room, folder: "/work" }, call as never, false);
    document.body.append(el);
    await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
    await openBead(beads[0].id);
    await vi.waitFor(() => expect(el.querySelector(".drawer .task-missing")?.textContent).toContain("Couldn't load"));
    await vi.advanceTimersByTimeAsync(POLL_MS + 1);
    await vi.waitFor(() => expect(shows).toBe(2));
    slow = false;
    await vi.advanceTimersByTimeAsync(POLL_MS + 1);
    await vi.waitFor(() => expect(el.querySelector(".drawer")?.textContent).toContain("Read at last."));
    expect(el.querySelector(".drawer .task-missing")).toBeNull();
  } finally {
    vi.useRealTimers();
    document.body.replaceChildren();
  }
});

it("folds secondary task text while keeping approval scope and actions outside disclosures", async () => {
  const { el, comments } = setup("blocked", { labels: ["needs-you"], description: "Keep this exact description." });
  comments.push({ author: "ops", text: "Unblock: approve only the staging deploy.", created_at: null });
  await vi.waitFor(() => expect(card(el)).not.toBeNull());
  await openBead(task.id);
  const panel = drawer(el)!;
  const description = panel.querySelector(".desc")!.closest("details")!;
  expect(description).not.toBeNull();
  expect(description.open).toBe(false);
  expect(description.textContent).toContain("Keep this exact description.");
  const approve = panel.querySelector(".approve")!;
  expect(approve.closest("details")).toBeNull();
  expect(panel.querySelector(".how")!.textContent).toBe("Next: approve only the staging deploy.");
  expect(panel.querySelector(".how")!.closest("details")).toBeNull();
  expect(panel.querySelector(".comment-box")!.closest("details")?.open).toBe(false);
});

it("keeps a task's expanded explanation and draft through a comment refresh", async () => {
  const { el, comments } = setup("open", { description: "Original description." });
  await vi.waitFor(() => expect(card(el)).not.toBeNull());
  await openBead(task.id);
  const details = drawer(el)!.querySelector(".desc")!.closest("details")!;
  details.open = true; details.dispatchEvent(new Event("toggle"));
  const draft = drawer(el)!.querySelector<HTMLTextAreaElement>('[name="comment"]')!;
  draft.value = "Keep my draft"; draft.dispatchEvent(new Event("input"));
  comments.push({ author: "ops", text: "New update.", created_at: null });
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(drawer(el)!.textContent).toContain("New update."));
  expect(drawer(el)!.querySelector(".desc")!.closest("details")?.open).toBe(true);
  expect(drawer(el)!.querySelector<HTMLTextAreaElement>('[name="comment"]')!.value).toBe("Keep my draft");
  const opened = drawer(el)!.querySelector(".desc")!.closest("details")!;
  opened.open = false; opened.dispatchEvent(new Event("toggle"));
  comments.push({ author: "ops", text: "Another update.", created_at: null });
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(drawer(el)!.textContent).toContain("Another update."));
  expect(drawer(el)!.querySelector(".desc")!.closest("details")?.open).toBe(false);
});
