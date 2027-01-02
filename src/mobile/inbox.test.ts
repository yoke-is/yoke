// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { shellView, type ShellActions, type ShellState } from "./shell";
import { inboxView } from "./inbox";
import { newInbox } from "./inboxLogic";

describe("the phone Inbox", () => {
  it("keeps a draft editable while its detail is reread, while write actions wait", () => {
    const item = { id: "a", revision: "r", title: "A question", body: "Words", project: "Project", section: "Needs you", actions: [{ id: "comment", label: "Comment", text: true as const }] };
    const s = { ...newInbox(), selected: item, draft: "My draft", busy: true, reading: true, opened: true };
    const act = { draft: vi.fn(), inboxAction: vi.fn() } as unknown as ShellActions;
    const read = inboxView([item], s, act);
    expect(read.querySelector("textarea")?.disabled, "a read must not dismiss the editor").toBe(false);
    expect(read.querySelector<HTMLButtonElement>("button[data-needs-text]")?.disabled).toBe(true);
    s.reading = false;
    expect(inboxView([item], s, act).querySelector("textarea")?.disabled).toBe(true);
  });
  it("uses the Mac's complete Inbox rather than only its terminal asks, and opens an item", () => {
    const items = ["Needs you", "Mentions", "Direct messages", "Tasks that need you"].map((section, i) => ({
      id: `item${i}`, revision: "v1", project: "Project", section, title: `Item ${i}`, body: "The whole message",
      actions: [{ id: "approve", label: "Approve" }],
    }));
    const act = { go: vi.fn(), openItem: vi.fn() } as unknown as ShellActions;
    const state = {
      tab: "waiting", link: { kind: "connected", mac: "Mac" }, stop: { kind: "idle" }, inbox: newInbox(),
      account: { kind: "signed_in", person: { sub: "owner", name: "Sam", email: "sam@example.test" } },
      control: { version: 1, projects: [], boards: {}, threads: {}, asks: [{ id: "old", project: "p", question: "Old ask" }], inbox: items, inbox_owner: "owner" },
    } as unknown as ShellState;
    const page = shellView(state, act);
    expect(page.querySelector("h1")?.textContent).toBe("Inbox");
    expect([...page.querySelectorAll(".inbox-row")].map((e) => e.textContent)).toHaveLength(items.length);
    expect(page.textContent).not.toContain("Old ask");
    (page.querySelector(".inbox-row") as HTMLButtonElement).click();
    expect(act.openItem).toHaveBeenCalledWith(items[0].id);
  });

  const actor = () => ({ openItem: vi.fn(), closeItem: vi.fn(), draft: vi.fn(), inboxAction: vi.fn(), rowAction: vi.fn(), withdrawInbox: vi.fn(), filterInbox: vi.fn(), openChat: vi.fn() });
  const question = { id: "q", revision: "r", project: "Bakery", section: "Needs you", title: "Maple: Take same-day orders?", from: "Maple asks", ask: "Take same-day orders?", line: "I recommend no.", at: 1, body: "All of it",
    chat: { project: "p", message: "m1" }, actions: [{ id: "approve", label: "Approve", quick: true as const }, { id: "comment", label: "Comment", text: true as const }, { id: "open", label: "Open" }] };
  const labels = (el: Element) => [...el.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent);
  const press = (el: Element, label: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === label)!.click();

  it("answers from a row that shows all it answers, and offers only Open where there is more to read", () => {
    const act = actor();
    const more = { ...question, id: "more", actions: [{ id: "approve", label: "Approve" }, { id: "open", label: "Open" }] };
    const el = inboxView([question, more], newInbox(), act);
    const [first, second] = [...el.querySelectorAll("li")];
    expect(first.querySelector(".row-title")!.textContent).toBe("Take same-day orders?");
    expect(first.querySelector(".row-where")!.textContent).toBe("Bakery · Maple asks");
    expect(labels(first).slice(1)).toEqual(["Approve", "Open"]);
    expect(labels(second).slice(1)).toEqual(["Open"]);
    press(first, "Approve");
    expect(act.rowAction).toHaveBeenCalledExactlyOnceWith("q", "approve");
    expect(act.openItem).not.toHaveBeenCalled();
  });
  it("says on the row that an answer is on its way, then that it is done, with nothing left to press", () => {
    const act = actor();
    const s = { ...newInbox(), selected: question, busy: true, phase: "queued" as const, notice: "Queued on this phone." };
    const sending = inboxView([question], newInbox(), act, { states: [s] });
    expect(sending.querySelector(".row-said")!.textContent).toBe("Queued on this phone.");
    expect(labels(sending.querySelector("li")!).slice(1)).toEqual(["Don't send"]);
    press(sending, "Don't send");
    expect(act.withdrawInbox).toHaveBeenCalledExactlyOnceWith("q");
    const gone = { ...question, actions: [] };
    const done = inboxView([gone], newInbox(), act, { states: [{ ...s, busy: false, done: true, selected: gone, actionNotice: "The Mac confirmed the action." }] });
    expect(done.querySelector(".row-said")!.textContent).toBe("Done");
    expect(labels(done.querySelector("li")!)).toHaveLength(1);
    expect(done.querySelector<HTMLButtonElement>(".inbox-row")!.disabled).toBe(true);
    const failed = inboxView([question], newInbox(), act, { states: [{ ...s, busy: false, actionNotice: "This item changed." }] });
    expect(failed.querySelector(".row-said")!.textContent).toBe("This item changed.");
    expect(labels(failed.querySelector("li")!)).toContain("Approve");
  });
  it("says an item is still opening instead of dropping a press on its row", () => {
    const act = actor();
    const el = inboxView([question], newInbox(), act, { states: [{ ...newInbox(), selected: question, busy: true, reading: true, phase: "queued", notice: "Queued on this phone. Not received by the Mac yet." }] });
    expect(el.querySelector(".row-said")!.textContent).toBe("Queued on this phone. Not received by the Mac yet.");
    expect(labels(el.querySelector("li")!)).toContain("Don't send");
    expect([...el.querySelectorAll<HTMLButtonElement>(".row-answers button")].map((b) => [b.textContent, b.disabled])).toEqual([["Approve", true], ["Open", false]]);
  });
  it("keeps the Mac's Undo on a row already dealt with", () => {
    const act = actor();
    const el = inboxView([{ ...question, settled: true, actions: [{ id: "handled", label: "Undo", quick: true }, { id: "open", label: "Open" }] }], newInbox(), act);
    press(el, "Undo");
    expect(act.rowAction).toHaveBeenCalledExactlyOnceWith("q", "handled");
  });
  it("marks a mention read on a swipe to the left, and never a question", () => {
    const swipe = (el: HTMLElement, x: number) => {
      for (const [type, at] of [["touchstart", 300], ["touchmove", x], ["touchend", x]] as const) {
        const touch = { clientX: at, clientY: 10 };
        el.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { touches: type === "touchend" ? [] : [touch], changedTouches: [touch] }));
      }
    };
    const act = actor();
    const seen = { id: "seen", label: "Mark read" };
    const el = inboxView([{ ...question, actions: [...question.actions, seen] }, { ...question, id: "m", section: "Mentions", actions: [seen] }], newInbox(), act);
    const [asks, mention] = [...el.querySelectorAll("li")];
    swipe(asks, 100);
    swipe(mention, 260);
    expect(act.rowAction).not.toHaveBeenCalled();
    swipe(mention, 100);
    expect(act.rowAction).toHaveBeenCalledExactlyOnceWith("m", "seen");
  });
  it("narrows the list, and says so when that leaves nothing", () => {
    const act = actor();
    const el = inboxView([question], newInbox(), act, { filter: "mentions" });
    expect([...el.querySelectorAll(".inbox-filter")].map((b) => [b.textContent, b.getAttribute("aria-pressed")])).toEqual([["All", "false"], ["Needs you 1", "false"], ["Mentions", "true"], ["Threads", "false"]]);
    expect(el.textContent).toContain("No new mentions.");
    press(el, "Threads");
    expect(act.filterInbox).toHaveBeenCalledExactlyOnceWith("threads");
  });
  it("offers the chat an item came from only when this phone has that project", () => {
    const act = actor();
    const open = { ...newInbox(), selected: question };
    expect(labels(inboxView([question], open, act, { projects: ["other"] }))).toEqual(["Approve", "Comment"]);
    press(inboxView([question], open, act, { projects: ["p"] }), "Open the chat it came from");
    expect(act.openChat).toHaveBeenCalledExactlyOnceWith("p", "m1");
  });
  it("counts on the tab and heads an open item with where it came from, its way back and Stop", () => {
    const act = { ...actor(), go: vi.fn(), stop: vi.fn() } as unknown as ShellActions;
    const state = (inbox = newInbox()) => ({
      tab: "waiting", link: { kind: "connected", mac: "Mac" }, stop: { kind: "idle" }, inbox,
      account: { kind: "signed_in", person: { sub: "owner", name: "Sam", email: "sam@example.test" } },
      control: { version: 1, projects: [], boards: {}, threads: {}, asks: [], inbox: [question, { ...question, id: "q2", at: 2 }], inbox_owner: "owner" },
    }) as unknown as ShellState;
    expect(shellView(state(), act).querySelector(".tab.on")!.textContent).toBe("Inbox 2");
    const el = shellView(state({ ...newInbox(), selected: question }), act);
    expect(el.querySelector("h1")!.textContent).toBe("Maple asks");
    expect(el.querySelector(".inbox-where")!.textContent).toBe("Bakery · 2 of 2");
    expect(labels(el.querySelector(".phone-head")!)).toEqual(["Back to Inbox", "Stop"]);
    el.querySelector<HTMLButtonElement>(".phone-head .inbox-back")!.click();
    expect(act.closeItem).toHaveBeenCalledOnce();
  });
});
