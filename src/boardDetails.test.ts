// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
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

describe("a card's Secret link button", () => {
  it.each(["task", "epic"] as const)("shares only the selected %s from beside its chat button", async (kind) => {
    const bead = { ...beads[0], issue_type: kind };
    const neighbor = { ...bead, id: "demo-2", description: "Another card's details." };
    const call = vi.fn(async (cmd: string) => {
      if (cmd === "beads_list") return [bead, neighbor];
      if (cmd === "bead_show") return { bead, comments: [{ author: "Person", text: "A separate comment.", created_at: null }] };
      throw new Error(cmd);
    });
    const share = vi.fn();
    const el = boardView({ ...room, folder: "/work" }, call as never, false, undefined, undefined, {
      mentions: () => [], show: vi.fn(), refer: vi.fn(),
      secretLink: (read: () => unknown) => {
        const button = document.createElement("button");
        button.setAttribute("aria-label", "Secret link");
        button.addEventListener("click", () => share(read()));
        return button;
      },
    });
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("beads_list", expect.anything()));
    await openBead(bead.id);
    await vi.waitFor(() => expect(el.querySelector('.drawer-head button[aria-label="Secret link"]')).not.toBeNull());
    const head = el.querySelector(".drawer-head")!;
    const link = head.querySelector<HTMLButtonElement>('button[aria-label="Secret link"]')!;
    expect(link.nextElementSibling).toBe(head.querySelector("button.refer"));
    link.click();
    expect(share).toHaveBeenCalledExactlyOnceWith({ kind, id: bead.id, title: bead.title, text: bead.description });
  });

  it("does not offer the publisher on a guest's card", async () => {
    const secretLink = vi.fn(() => document.createElement("button"));
    const el = boardView(room, vi.fn(async () => beads) as never, true, undefined, undefined, {
      mentions: () => [], show: vi.fn(), refer: vi.fn(), secretLink,
    });
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
    await openBead("demo-1");
    expect(el.querySelector(".drawer-head .refer")).not.toBeNull();
    expect(secretLink).not.toHaveBeenCalled();
  });
});

describe("the host's card panel and moves", () => {
  afterEach(() => document.body.replaceChildren());

  it("renames the bead from the panel's title and leaves its description alone", async () => {
    const { el, writes } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const title = drawer(el)!.querySelector<HTMLInputElement>(".title-edit")!;
    title.value = "Card detail panel";
    title.dispatchEvent(new Event("blur"));
    await vi.waitFor(() => expect(writes).toEqual([{ kind: "title", title: "Card detail panel" }]));
    await vi.waitFor(() => expect(card(el).textContent).toContain("Card detail panel"));
    expect(drawer(el)!.querySelector(".desc")?.textContent).toBe("Brand blue.");
  });

  it("displays a legacy multiline title on one line without rewriting it on blur", async () => {
    const { el, writes } = setup("open", { title: "First line\nSecond line" });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead(task.id);
    const title = drawer(el)!.querySelector<HTMLInputElement>("input.title-edit")!;
    expect(title.value).toBe("First line Second line");
    title.dispatchEvent(new Event("blur"));
    expect(writes).toEqual([]);
  });

  it("doesn't save a half-typed title when a re-render takes the field away", async () => {
    const { el, writes } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const title = drawer(el)!.querySelector<HTMLInputElement>(".title-edit")!;
    title.value = "Card det";
    title.remove();
    title.dispatchEvent(new Event("blur"));
    await new Promise((r) => setTimeout(r, 20));
    expect(writes).toEqual([]);
  });

  it("posts a message about the task to the project chat, and shows an agent's comment on the next poll", async () => {
    const { el, writes, tell, comments, discuss } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const box = drawer(el)!.querySelector<HTMLTextAreaElement>("textarea[name=discussion]")!;
    box.value = "Make the box sticky.";
    box.dispatchEvent(new Event("input"));
    drawer(el)!.querySelector("form.discussion-box")!.dispatchEvent(new Event("submit", { cancelable: true }));
    await vi.waitFor(() => expect(discuss).toHaveBeenCalledWith("yoke-5si.6", "Make the box sticky.", false, null));
    // The chat carries it to the agents: nothing is written to bd, and no ticket goes beside it.
    expect(writes).toEqual([]);
    expect(tell).not.toHaveBeenCalled();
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
    expect(drawer(el)!.querySelector(".drawer-head")!.nextElementSibling).toBe(section);
    expect([...section.querySelectorAll("strong")].map((label) => label.textContent)).toEqual(["The blocker", "Proposed fix", "What you can do"]);
    const box = drawer(el)!.querySelector<HTMLTextAreaElement>("textarea[name=discussion]")!;
    box.value = "half-typed";
    box.dispatchEvent(new Event("input"));
    section.querySelector<HTMLButtonElement>("button.approve")!.click();
    await vi.waitFor(() => expect(writes).toEqual([{ kind: "comment", text: "Approved. Go ahead." }]));
    await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(drawer(el)!.querySelector<HTMLTextAreaElement>("textarea[name=discussion]")!.value).toBe("half-typed"));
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
    expect(section.querySelector(".why")?.textContent).toBe("No blocker details yet.");
    expect(section.querySelector(".proposal")?.textContent).toBe("No separate fix was recorded.");
    expect(section.querySelector(".how")?.textContent).toBe("approve the staging deploy.");
    expect(drawer(el)!.querySelector<HTMLElement>(".drawer-head .chip")!.style.getPropertyValue("--dot")).toBe("var(--bad, #a61b1b)");
    section.querySelector<HTMLButtonElement>("button.approve")!.click();
    await vi.waitFor(() => expect(writes).toEqual([{ kind: "comment", text: "Approved. Go ahead." }]));
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".unblock .approve")).toBeNull());
    expect(drawer(el)!.querySelector(".unblock .proposal")?.textContent).toBe("No separate fix was recorded.");
    expect(drawer(el)!.querySelector(".unblock .how")?.textContent).toBe("approve the staging deploy.");
  });

  it("shows a structured Needs-you note and puts the approval under what you can do", async () => {
    const { el, comments } = setup("open", { labels: ["needs-you"] });
    comments.push({ author: "ops", text: "Unblock:\nThe blocker: Staging still uses yesterday's build.\nProposed fix: Deploy the tested build.\nWhat you can do: Approve the staging deploy.", created_at: null });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const section = drawer(el)!.querySelector<HTMLElement>(".unblock.needs-you")!;
    // It starts open, and its heading closes it.
    expect([section.classList.contains("collapsed"), section.querySelector("h3 > .needs-toggle")?.getAttribute("aria-expanded")]).toEqual([false, "true"]);
    expect(section.querySelector(".why")?.textContent).toBe("Staging still uses yesterday's build.");
    expect(section.querySelector(".proposal")?.textContent).toBe("Deploy the tested build.");
    expect(section.querySelector(".how")?.textContent).toBe("Approve the staging deploy.");
    expect(section.querySelector(".needs-you-action .approve")?.textContent).toBe("Approve");
    comments.push({ author: "ops", text: "Approved. Go ahead.", created_at: null });
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".needs-you-action .approve")).toBeNull());
    expect(drawer(el)!.querySelector(".unblock .how")?.textContent).toBe("Approve the staging deploy.");
  });

  it("shows a structured note on a blocked card without Needs you as its blocker, fix and next step, never its labels", async () => {
    const { el, comments } = setup("blocked");
    comments.push({ author: "ops", text: "Unblock:\nThe blocker: Staging still uses yesterday's build.\nProposed fix: Deploy the tested build.\nWhat you can do: Approve the staging deploy.", created_at: null });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".unblock .how")?.textContent).toBe("Next: Approve the staging deploy."));
    const section = drawer(el)!.querySelector<HTMLElement>(".unblock")!;
    expect(section.classList.contains("needs-you")).toBe(false);
    expect(section.querySelector("h3")?.textContent).toBe("Blocked");
    expect(section.querySelector(".why")?.textContent).toBe("Staging still uses yesterday's build.");
    expect(section.querySelector(".proposal")?.textContent).toBe("Proposed fix: Deploy the tested build.");
    expect(section.textContent).not.toMatch(/The blocker:|What you can do:/);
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
    expect(chips(".card-comment")).toContainEqual(["bd close yoke-9", true]);
  });

  it("links a card waiting on another task to that task", async () => {
    const other = { ...task, id: "yoke-5si.7", title: "Other", status: "open" } as Bead;
    const { el } = setup("open", { dependencies: [{ depends_on_id: "yoke-5si.7", type: "blocks" }] }, [other]);
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".unblock")).not.toBeNull());
    const section = drawer(el)!.querySelector(".unblock")!;
    expect(section.textContent).toContain("Finish task-5si.7 P1,");
    expect(section.classList.contains("needs-you")).toBe(false);
    expect(drawer(el)!.querySelector(".task-assignee")!.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const open = [...drawer(el)!.querySelectorAll<HTMLButtonElement>(".unblock-actions button")].find((b) => b.textContent === "Open task-5si.7")!;
    expect(open.title).toBe("Open task-5si.7");
    open.click();
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".drawer-head .chip")!.querySelector(".pill-id")?.textContent).toBe("task-5si.7"));
  });

  it("posts an Approve pressed while a rename is still saving", async () => {
    const { el, call, writes, comments } = setup("blocked", { labels: ["needs-you"] });
    comments.push({ author: "ops", text: "Unblock: approve the staging deploy.", created_at: null });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".unblock button.approve")).not.toBeNull());
    const real = call.getMockImplementation()!;
    let finish!: () => void;
    // The title write holds until `finish`.
    call.mockImplementation(((cmd: string, args?: Record<string, unknown>) =>
      cmd === "bead_write" && (args!.write as { kind: string }).kind === "title" ? new Promise((r) => (finish = () => r(real(cmd, args)))) : real(cmd, args)) as typeof real);
    const title = drawer(el)!.querySelector<HTMLInputElement>(".title-edit")!;
    title.value = "Card detail panel";
    title.dispatchEvent(new Event("blur"));
    drawer(el)!.querySelector<HTMLButtonElement>(".unblock button.approve")!.click();
    await vi.waitFor(() => expect(writes).toContainEqual({ kind: "comment", text: "Approved. Go ahead." }));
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
    expect(css).toMatch(/\.board-view \.prio, \.bead-pill \.prio, \.board-view \.size-pill,[^{}]*\{[^}]*border-radius: var\(--radius-chip\)/);
    expect(css).toMatch(/\.board-view \.size-pill \{[^}]*background: transparent; border: 1px solid var\(--ink, #15140F\)/);
  });

  it.each([
    ["low", "Low"], ["medium", "Medium"], ["high", "High"], ["very-high", "Very high"],
  ])("shows the %s risk level in the task fields and marks the displayed blocked status", async (code, name) => {
    const { el } = setup("open", { labels: ["blocked", `risk:${code}`] });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead(task.id);
    expect(drawer(el)!.querySelector("dd[data-status=blocked]")?.textContent).toBe("Blocked");
    // The same pill, the level's name, on the card and in the task panel.
    expect(drawer(el)!.querySelector(`.risk-pill[data-risk=${code}]`)?.textContent).toBe(name);
    expect(card(el).querySelector(".risk-pill")?.textContent).toBe(name);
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

it("keeps the current task and discussion draft when its header pill is activated", async () => {
  const { el, call } = setup();
  await vi.waitFor(() => expect(card(el)).not.toBeNull());
  await openBead("yoke-5si.6");
  const comment = el.querySelector<HTMLTextAreaElement>('textarea[name="discussion"]')!;
  comment.value = "Unsent message";
  comment.dispatchEvent(new Event("input"));
  const reads = call.mock.calls.filter(([cmd]) => cmd === "bead_show").length;
  el.querySelector<HTMLButtonElement>(".drawer-head .pill-open")!.click();
  expect(call.mock.calls.filter(([cmd]) => cmd === "bead_show")).toHaveLength(reads);
  expect(document.activeElement).toBe(el.querySelector(".title-edit"));
  expect(el.querySelector<HTMLTextAreaElement>('textarea[name="discussion"]')?.value).toBe("Unsent message");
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

it("focuses the current loading or error status without re-fetching from the header", async () => {
  let fail!: (error: unknown) => void;
  const detail = new Promise((_, reject) => { fail = reject; });
  const call = vi.fn(async (cmd: string) => cmd === "beads_list" ? beads : detail);
  // A folder no other test opened this card in, so there is no last copy to show, and a card
  // the list doesn't hold, so there is no list copy either.
  const el = boardView({ ...room, folder: "/work-first-read" }, call as never, false);
  document.body.append(el);
  await vi.waitFor(() => expect(el.querySelector(".card")).not.toBeNull());
  const opening = openBead("demo-unlisted");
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

it("shows every part of the task open: Needs you under the title, then the assignee, details and discussion", async () => {
  const { el, comments } = setup("blocked", { labels: ["needs-you", "size:S"], description: "Keep this exact description." });
  comments.push({ author: "ops", text: "Unblock: approve only the staging deploy.", created_at: null });
  await vi.waitFor(() => expect(card(el)).not.toBeNull());
  await openBead(task.id);
  const panel = drawer(el)!;
  // The audit log is the one part that opens and closes.
  expect([...panel.querySelectorAll("details")].map((d) => d.className)).toEqual(["task-audit"]);
  const title = panel.querySelector(".title-edit")!;
  const head = panel.querySelector(".drawer-head")!;
  expect(head.contains(title)).toBe(true);
  const needsYou = panel.querySelector(".unblock.needs-you")!;
  const assignee = panel.querySelector(".task-assignee")!;
  expect(head.nextElementSibling).toBe(needsYou);
  const [properties, main] = needsYou.nextElementSibling!.children;
  expect([properties.className, main.className]).toEqual(["task-properties", "task-main"]);
  expect(properties.firstElementChild).toBe(assignee);
  expect(assignee.nextElementSibling?.getAttribute("data-task-section")).toBe("details");
  expect([...panel.querySelectorAll("[data-task-section]")].map((n) => n.getAttribute("data-task-section"))).toEqual(["details", "description", "discussion", "audit log"].filter((s) => panel.querySelector(`[data-task-section="${s}"]`)));
  expect(panel.querySelector('[data-task-section="details"] dl')!.textContent).toContain("Priority");
  for (const part of ["description", "discussion", "audit log"]) expect(main.querySelector(`[data-task-section="${part}"]`), part).not.toBeNull();
  expect(panel.querySelector('[data-task-section="description"] .desc')!.textContent).toContain("Keep this exact description.");
  expect(panel.querySelector('[data-task-section="discussion"] .discussion-box')).not.toBeNull();
  expect(panel.querySelector('[data-task-section="discussion"]')!.textContent).toContain("Unblock: approve only the staging deploy.");
  expect(needsYou.querySelector(".how")!.textContent).toBe("approve only the staging deploy.");
  expect(needsYou.querySelector(".needs-you-action .approve")!.textContent).toBe("Approve");
});

it("keeps a discussion draft through a comment refresh", async () => {
  const { el, comments } = setup("open", { description: "Original description." });
  await vi.waitFor(() => expect(card(el)).not.toBeNull());
  await openBead(task.id);
  const draft = drawer(el)!.querySelector<HTMLTextAreaElement>('[name="discussion"]')!;
  draft.value = "Keep my draft"; draft.dispatchEvent(new Event("input"));
  comments.push({ author: "ops", text: "New update.", created_at: null });
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(drawer(el)!.textContent).toContain("New update."));
  expect(drawer(el)!.querySelector(".desc")!.textContent).toContain("Original description.");
  expect(drawer(el)!.querySelector<HTMLTextAreaElement>('[name="discussion"]')!.value).toBe("Keep my draft");
});
