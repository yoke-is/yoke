// @vitest-environment happy-dom
import { onUsed } from "./called";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import { type Bead } from "./boardLogic";
import { room, beads, hostBoard as setup, hostTask as task, hostCard as card, hostDrawer as drawer, cardBox, cardSend, typeInCard } from "./boardTestFixtures";
import { h, stillShown } from "./dom";
import { observeStop } from "./stopSignal";

afterEach(() => stopBoard());

/** Press the open card's Blocked button: the dialog it opens. */
function openBlocked(el: HTMLElement): HTMLElement {
  el.querySelector<HTMLButtonElement>(".drawer .task-top .blocked-button")!.click();
  return document.querySelector<HTMLElement>("dialog.blocked-dialog")!;
}

/** A card open that waits on another task. */
async function waiting() {
  const other = { ...task, id: "yoke-5si.7", title: "Other", status: "open" } as Bead;
  const { el } = setup("open", { dependencies: [{ depends_on_id: "yoke-5si.7", type: "blocks" }] }, [other]);
  document.body.replaceChildren(el);
  await vi.waitFor(() => expect(card(el)).not.toBeNull());
  await openBead("yoke-5si.6");
  await vi.waitFor(() => expect(el.querySelector(".drawer .blocked-button")).not.toBeNull());
  return { el, other, shown: () => drawer(el)! };
}

describe("a blocked card's dialog", () => {
  it.each(["task", "epic"])("lists the %s it waits on by its alias and title, and its pill opens it and closes the dialog", async (kind) => {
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
    const dialog = openBlocked(el);
    const row = dialog.querySelector<HTMLElement>(".blockers li")!;
    expect(row.querySelector(".pill-id")!.textContent).toBe(`${kind}-2`);
    expect(row.lastElementChild!.textContent).toBe(blocker.title);
    row.querySelector<HTMLElement>(".pill-id")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_show", { id: "r1", bead: "demo-2" }));
    await vi.waitFor(() => expect(el.querySelector(".drawer-head .chip")?.querySelector(".pill-id")?.textContent).toBe(`${kind}-2`));
    expect(document.querySelector("dialog.blocked-dialog")).toBeNull();
  });

  it("sits beside the status, closes on Escape with focus back on its button, and leaves the card open", async () => {
    const { el, shown } = await waiting();
    expect(shown().querySelector<HTMLSelectElement>(".task-status select")!.value).toBe("blocked");
    expect(shown().querySelector(".unblock")).toBeNull();
    const dialog = openBlocked(el);
    expect(dialog.querySelector("h2")!.textContent).toBe("What blocks task-5si.6");
    expect(document.activeElement).toBe(dialog.querySelector(".dialog-x"));
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(document.querySelector("dialog.blocked-dialog")).toBeNull();
    expect(document.activeElement).toBe(shown().querySelector(".blocked-button"));
  });

  it("follows the card while open: a new title shows, the same words stay put, and it closes once nothing blocks the card", async () => {
    const { el, other, shown } = await waiting();
    const dialog = openBlocked(el);
    const list = dialog.querySelector(".blockers")!;
    // As a pull request's state does, loading into the words after they are drawn.
    list.setAttribute("data-loaded", "");
    const row = shown().querySelector(".task-state");
    shown().querySelector<HTMLElement>(".arci-toggle")!.click();
    expect(shown().querySelector(".task-state")).not.toBe(row);
    expect(dialog.querySelector(".blockers")).toBe(list);
    dialog.querySelector<HTMLElement>(".blockers button, .blockers [tabindex]")!.focus();
    other.title = "Renamed meanwhile";
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(dialog.querySelector(".blockers")!.textContent).toContain("Renamed meanwhile"));
    expect(dialog.querySelector(".blockers")!.contains(document.activeElement)).toBe(true);
    other.status = "closed";
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(document.querySelector("dialog.blocked-dialog")).toBeNull());
    expect(shown().querySelector(".blocked-button")).toBeNull();
    expect(shown().querySelector<HTMLSelectElement>(".task-status select")!.value).toBe("backlog");
    // Its button is gone, so focus stays in the card.
    expect(document.activeElement).toBe(shown().querySelector("button.close"));
  });

  it("reads a pull request it names again while it stays open, though no task changes", async () => {
    observeStop(false);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      let state = "open";
      const { el, call, comments } = setup("open", { labels: ["blocked"] });
      const tasks = call.getMockImplementation()!;
      call.mockImplementation(async (cmd, args) => cmd === "pull_request" ? { repo: "team/app", url: "https://github.com/team/app/pull/77", state } as never : tasks(cmd, args));
      comments.push({ author: "ops", text: "Unblock: merge https://github.com/team/app/pull/77", created_at: null });
      document.body.replaceChildren(el);
      await vi.waitFor(() => expect(card(el)).not.toBeNull());
      await openBead("yoke-5si.6");
      const dialog = openBlocked(el);
      const pill = () => dialog.querySelector<HTMLElement>(".pr-pill");
      await vi.waitFor(() => expect(pill()?.dataset.state).toBe("open"));
      const kept = pill();
      state = "merged";
      vi.advanceTimersByTime(121_000);
      await vi.waitFor(() => expect(pill()?.dataset.state).toBe("merged"));
      expect(pill()).toBe(kept);
    } finally { vi.useRealTimers(); }
  });

  it("says the label that holds a card waiting on nothing else", async () => {
    const { el } = setup("open", { labels: ["blocked"] });
    document.body.replaceChildren(el);
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const dialog = openBlocked(el);
    expect([dialog.querySelector(".why")!.textContent, dialog.querySelector(".blockers")]).toEqual(["Marked blocked", null]);
  });

  it("goes when the board does", async () => {
    const { el } = await waiting();
    openBlocked(el);
    stopBoard();
    expect(document.querySelector("dialog.blocked-dialog")).toBeNull();
  });
});

describe("the row under a card's title", () => {
  it("names the status and the epic a task is part of, whose pill opens it; an epic names none", async () => {
    const epic = { ...task, id: "yoke-5si", title: "The epic", issue_type: "epic", status: "open" } as Bead;
    const { el, call } = setup("in_progress", { parent: "yoke-5si", assignee: "cook" }, [epic]);
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const row = () => drawer(el)!.querySelector<HTMLElement>(".task-top > .task-state")!;
    expect(row().querySelector<HTMLSelectElement>(".task-status select")!.value).toBe("in_progress");
    expect(row().querySelector(".task-from")!.firstChild!.textContent).toBe("From");
    expect(row().querySelector<HTMLElement>(".task-from .chip")!.title).toContain("The epic");
    const pill = () => row().querySelector<HTMLElement>(".task-from .pill-open")!;
    const drawn = pill();
    drawn.focus();
    drawer(el)!.querySelector<HTMLElement>(".arci-toggle")!.click();
    expect(pill()).not.toBe(drawn);
    expect(document.activeElement).toBe(pill());
    row().querySelector<HTMLElement>(".task-from .pill-id")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_show", expect.objectContaining({ bead: "yoke-5si" })));
    await vi.waitFor(() => expect(drawer(el)!.dataset.card).toBe("yoke-5si"));
    expect(row().querySelector(".task-from")).toBeNull();
  });

  it("still opens an epic the list doesn't hold, and says Blocked in its Status where Needs you has the detail", async () => {
    const { el, call } = setup("open", { parent: "yoke-gone", labels: ["needs-you"] });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const row = drawer(el)!.querySelector<HTMLElement>(".task-state")!;
    expect([row.querySelector<HTMLSelectElement>(".task-status select")!.value, row.querySelector(".blocked-button")]).toEqual(["blocked", null]);
    expect(drawer(el)!.querySelector(".task-meta .unblock.needs-you")).not.toBeNull();
    row.querySelector<HTMLElement>(".task-from .pill-id")!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_show", expect.objectContaining({ bead: "yoke-gone" })));
  });
});

describe("a card's ARCI", () => {
  it("starts open, folds from its heading and stays folded over redraws, and is open again on another card", async () => {
    const other = { ...task, id: "yoke-5si.7", title: "Other", status: "open" } as Bead;
    const { el } = setup("open", {}, [other]);
    document.body.replaceChildren(el);
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const toggle = () => drawer(el)!.querySelector<HTMLButtonElement>(".arci-toggle")!;
    const rows = () => drawer(el)!.querySelectorAll(".arci-row").length;
    expect([toggle().textContent, toggle().getAttribute("aria-expanded"), rows() > 0]).toEqual(["ARCI", "true", true]);
    toggle().focus();
    toggle().click();
    expect([toggle().getAttribute("aria-expanded"), rows(), document.activeElement === toggle()]).toEqual(["false", 0, true]);
    window.dispatchEvent(new Event("focus"));
    await new Promise((r) => setTimeout(r, 20));
    expect(rows()).toBe(0);
    await openBead("yoke-5si.7");
    expect([toggle().getAttribute("aria-expanded"), rows() > 0]).toEqual(["true", true]);
    el.remove();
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

  it.each(["task", "epic"])("stays the open %s's button, focus too, through a redraw, but not once another card opens", async (kind) => {
    const both = ["demo-1", "demo-2"].map((id) => ({ ...beads[0], id, issue_type: kind }));
    const call = async (cmd: string, args?: Record<string, unknown>) =>
      cmd === "beads_list" ? both : { bead: both.find((b) => b.id === args?.bead), comments: [] };
    const el = boardView({ ...room, folder: "/work" }, call as never, false, undefined, undefined, {
      mentions: () => [], show: vi.fn(), secretLink: () => h("button", { class: "secret" }),
    });
    document.body.replaceChildren(el);
    openBead("demo-1");
    const secret = () => el.querySelector<HTMLElement>(".secret");
    await vi.waitFor(() => expect(secret()).not.toBeNull());
    // Opened again, the card is drawn at once from its last read, and once more when that read ends.
    openBead("demo-1");
    const pressed = secret()!;
    pressed.focus();
    await vi.waitFor(() => expect(pressed.isConnected).toBe(false));
    expect(document.activeElement).toBe(secret());
    expect(stillShown(pressed)).toBe(true);
    openBead("demo-2");
    await vi.waitFor(() => expect(el.querySelector('[data-card="demo-2"] .secret')).not.toBeNull());
    expect(stillShown(pressed)).toBe(false);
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
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it("renames the bead from the panel's title and leaves its description alone", async () => {
    const { el, writes } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const title = drawer(el)!.querySelector<HTMLInputElement>(".title-edit")!;
    const counted: string[] = [];
    onUsed((f) => counted.push(f));
    title.value = "Card detail panel";
    title.dispatchEvent(new Event("blur"));
    await vi.waitFor(() => expect(writes).toEqual([{ kind: "title", title: "Card detail panel" }]));
    await vi.waitFor(() => expect(card(el).textContent).toContain("Card detail panel"));
    expect(counted).toEqual(["task_changed"]);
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

  /** A title half typed, with the caret after "Card". `leaves` blurs it as Chromium does, still on the page, when a redraw takes it off. */
  async function halfTyped(leaves = true) {
    const { el, writes, call } = setup("open", {}, [{ ...task, id: "yoke-5si.7", title: "Other" } as Bead]);
    document.body.replaceChildren(el);
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead(task.id);
    const field = () => drawer(el)!.querySelector<HTMLInputElement>(".title-edit")!;
    const title = field();
    title.focus();
    title.value = "Card det";
    title.setSelectionRange(4, 4);
    const replace = Element.prototype.replaceChildren;
    if (leaves) vi.spyOn(Element.prototype, "replaceChildren").mockImplementation(function (this: Element, ...nodes) {
      if (title === document.activeElement && this.contains(title)) title.blur();
      replace.apply(this, nodes);
    });
    return { writes, call, title, field, redraw: () => el.querySelector<HTMLElement>(".arci-toggle")!.click() };
  }

  it("keeps a half-typed title, its caret and focus through a redraw, and saves it once they leave", async () => {
    const { writes, title, field, redraw } = await halfTyped();
    redraw();
    await new Promise((r) => setTimeout(r, 20));
    expect(field()).not.toBe(title);
    expect(document.activeElement).toBe(field());
    expect([field().value, field().selectionStart, writes]).toEqual(["Card det", 4, []]);
    field().blur();
    await vi.waitFor(() => expect(writes).toEqual([{ kind: "title", title: "Card det" }]));
  });

  it("shows someone else's rename in a title nobody changed, and saves nothing when they leave it", async () => {
    const { writes, call, title, field } = await halfTyped();
    title.value = task.title;
    const answer = call.getMockImplementation()!;
    call.mockImplementation(async (cmd, args) => {
      const got = await answer(cmd, args);
      return cmd === "bead_show" ? { ...(got as object), bead: { ...task, title: "Their title" } } as never : got;
    });
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(field().value).toBe("Their title"));
    expect(document.activeElement).toBe(field());
    field().blur();
    await new Promise((r) => setTimeout(r, 20));
    expect(writes).toEqual([]);
  });

  it("holds a redraw while a word of the title is being composed", async () => {
    const { title, field, redraw } = await halfTyped();
    title.dispatchEvent(new Event("compositionstart"));
    redraw();
    expect(field()).toBe(title);
    title.dispatchEvent(new Event("compositionend"));
    await vi.waitFor(() => expect(field()).not.toBe(title));
  });

  it("saves the title on Return, not on the one that takes an input method's word", async () => {
    const { writes, field } = await halfTyped();
    const press = (key: string, keyCode = 0) => field().dispatchEvent(new KeyboardEvent("keydown", { key, keyCode, bubbles: true }));
    field().value = "東京";
    press("Enter", 229);
    press("Escape", 229);
    expect(document.activeElement).toBe(field());
    await new Promise((r) => setTimeout(r));
    expect([document.activeElement === field(), field().value, writes]).toEqual([true, "東京", []]);
    press("Enter");
    await vi.waitFor(() => expect(writes).toEqual([{ kind: "title", title: "東京" }]));
  });

  it.each([["Chromium", true], ["WebKit", false]])("saves a half-typed title to its own task when another opens over it, in %s", async (_, leaves) => {
    const { writes, call } = await halfTyped(leaves);
    openBead("yoke-5si.7");
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith("bead_write", expect.objectContaining({ bead: task.id, write: { kind: "title", title: "Card det" } })));
    expect(writes).toHaveLength(1);
  });

  it("posts a message about the task to the project chat, and shows an agent's comment on the next poll", async () => {
    const { el, writes, tell, comments, discuss } = setup();
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    typeInCard(el, "Make the box sticky.");
    cardSend(el).click();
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
    expect(drawer(el)!.querySelector("[data-task-section=description]")!.nextElementSibling).toBe(section);
    expect([...section.querySelectorAll("strong")].map((label) => label.textContent)).toEqual(["The blocker", "Proposed fix", "What you can do"]);
    typeInCard(el, "half-typed");
    section.querySelector<HTMLButtonElement>("button.approve")!.click();
    await vi.waitFor(() => expect(writes).toEqual([{ kind: "comment", text: "Approved. Go ahead." }]));
    await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(cardBox(el)!.value).toBe("half-typed"));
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
    const { el, writes, comments } = setup("blocked");
    comments.push({ author: "ops", text: "Unblock:\nThe blocker: Staging still uses yesterday's build.\nProposed fix: Deploy the tested build.\nWhat you can do: Approve the staging deploy.", created_at: null });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".blocked-button")).not.toBeNull());
    const section = openBlocked(el);
    await vi.waitFor(() => expect(section.querySelector(".how")?.textContent).toBe("Next: Approve the staging deploy."));
    expect(section.querySelector(".why")?.textContent).toBe("Staging still uses yesterday's build.");
    expect(section.querySelector(".proposal")?.textContent).toBe("Proposed fix: Deploy the tested build.");
    expect(section.textContent).not.toMatch(/The blocker:|What you can do:/);
    // Approving answers it: the dialog closes and the card shows the comment.
    section.querySelector<HTMLButtonElement>(".approve")!.click();
    expect(document.querySelector("dialog.blocked-dialog")).toBeNull();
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
    expect(chips(".card-comment")).toContainEqual(["bd close yoke-9", true]);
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

  it("shows Size in the header's ID pill, with what it means", async () => {
    const { el } = setup("open", { labels: ["size:S"] });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    const pill = drawer(el)!.querySelector<HTMLElement>(".drawer-head .pill-size")!;
    expect([pill.textContent, pill.title]).toEqual(["S", "Size S: up to a day"]);
  });

  it.each([
    ["low", "Low"], ["medium", "Medium"], ["high", "High"], ["very-high", "Very high"],
  ])("shows the %s risk level in the task panel", async (code, name) => {
    const { el } = setup("open", { labels: ["blocked", `risk:${code}`] });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead(task.id);
    // The same pill, the level's name, on the card and in the task panel.
    expect(drawer(el)!.querySelector(`.risk-pill[data-risk=${code}]`)?.textContent).toBe(name);
    expect(card(el).querySelector(".risk-pill")?.textContent).toBe(name);
  });

  it("shows each label but Size as a chip that filters the board until cleared", async () => {
    const other = { ...task, id: "yoke-9", title: "Site copy", labels: ["site"] };
    const { el } = setup("open", { labels: ["size:S", "ui", "needs-you"] }, [other]);
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead("yoke-5si.6");
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".label-chip")).not.toBeNull());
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
  typeInCard(el, "Unsent message");
  const reads = call.mock.calls.filter(([cmd]) => cmd === "bead_show").length;
  el.querySelector<HTMLButtonElement>(".drawer-head .pill-open")!.click();
  expect(call.mock.calls.filter(([cmd]) => cmd === "bead_show")).toHaveLength(reads);
  expect(document.activeElement).toBe(el.querySelector(".title-edit"));
  expect(cardBox(el)?.value).toBe("Unsent message");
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

it("shows every part of the task open: the description under the title, then Needs you, the assignee and the chat", async () => {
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
  const description = panel.querySelector('[data-task-section="description"]')!;
  expect(panel.querySelector(".task-meta")!.firstElementChild).toBe(description);
  expect(head.parentElement!.nextElementSibling!.contains(description)).toBe(true);
  expect(description.nextElementSibling).toBe(needsYou);
  expect(needsYou.compareDocumentPosition(assignee) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect([...panel.querySelectorAll("[data-task-section]")].map((n) => n.getAttribute("data-task-section"))).toEqual(["description", "audit log", "discussion"]);
  expect(panel.querySelector('[data-task-section="description"] .desc')!.textContent).toContain("Keep this exact description.");
  expect(cardBox(el)).not.toBeNull();
  expect(panel.querySelector('[data-task-section="discussion"]')!.textContent).toContain("Unblock: approve only the staging deploy.");
  expect(needsYou.querySelector(".how")!.textContent).toBe("approve only the staging deploy.");
  expect(needsYou.querySelector(".needs-you-action .approve")!.textContent).toBe("Approve");
});

it("puts the status first among the properties of a wide panel, and back under the title of a narrow one", async () => {
  let width = 620;
  const watching = new Set<() => void>();
  const resized = () => watching.forEach((told) => told());
  const size = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.matches(".drawer") ? width : 0; });
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly told: () => void) {}
    observe(el: Element) { if (el.matches(".drawer")) watching.add(this.told); }
    disconnect() { watching.delete(this.told); }
  });
  try {
    const { el } = setup("blocked", { labels: ["size:S"], description: "What it says." });
    await vi.waitFor(() => expect(card(el)).not.toBeNull());
    await openBead(task.id);
    const states = () => [...drawer(el)!.querySelectorAll(".task-state")].map((n) => n.parentElement!.className);
    expect(states()).toEqual(["task-side"]);
    expect(drawer(el)!.querySelector(".task-side")!.firstElementChild!.className).toBe("task-state");
    const button = drawer(el)!.querySelector<HTMLElement>(".blocked-button")!;
    button.focus();
    width = 619;
    resized();
    expect(states()).toEqual(["task-top"]);
    expect(document.activeElement).toBe(button);
    width = 900;
    resized();
    expect(states()).toEqual(["task-side"]);
    // A redraw draws the row afresh and leaves one, in the same place.
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(drawer(el)!.querySelector(".blocked-button")).not.toBe(button));
    expect(states()).toEqual(["task-side"]);
  } finally {
    size.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("keeps a discussion draft through a comment refresh", async () => {
  const { el, comments } = setup("open", { description: "Original description." });
  await vi.waitFor(() => expect(card(el)).not.toBeNull());
  await openBead(task.id);
  typeInCard(el, "Keep my draft");
  comments.push({ author: "ops", text: "New update.", created_at: null });
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(drawer(el)!.textContent).toContain("New update."));
  expect(drawer(el)!.querySelector(".desc")!.textContent).toContain("Original description.");
  expect(cardBox(el)!.value).toBe("Keep my draft");
});

it("shows a long description's first lines, all of it on request, and keeps it open through a redraw", async () => {
  const { el } = setup("open", { description: "Line.\n".repeat(40) });
  await vi.waitFor(() => expect(card(el)).not.toBeNull());
  await openBead(task.id);
  const more = () => drawer(el)!.querySelector<HTMLButtonElement>(".desc-more")!;
  expect(drawer(el)!.querySelector(".desc.clamped")).not.toBeNull();
  more().click();
  expect(drawer(el)!.querySelector(".desc.clamped")).toBeNull();
  expect([more().textContent, more().hidden]).toEqual(["Show less", false]);
  window.dispatchEvent(new Event("focus"));
  await new Promise((r) => setTimeout(r, 20));
  expect(more().getAttribute("aria-expanded")).toBe("true");
});
