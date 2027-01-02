// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { shellView, type ShellActions, type ShellState } from "./shell";
import { newInbox } from "./inboxLogic";

describe("the phone Inbox", () => {
  it("keeps a draft editable while its detail is reread, while write actions wait", async () => {
    const { inboxView } = await import("./inbox");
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
});
