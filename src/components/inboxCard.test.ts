// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { BeadDetail } from "../boardLogic";

const app = vi.hoisted(() => ({
  state: { role: "host", projects: [{ id: "p", name: "Yoke", chief: "AD", kitchen: { host: "local" } }], mode: { kind: "inbox" } },
  call: vi.fn(),
  render: vi.fn(),
}));
vi.mock("../app", () => app);
const chat = vi.hoisted(() => ({ sendMessage: vi.fn(async (..._a: unknown[]) => true), tellConcierge: vi.fn(async (..._a: unknown[]) => true) }));
vi.mock("../chat", () => chat);

const detail: BeadDetail = {
  bead: { id: "yoke-9", title: "Merge the release", status: "open", priority: 1, issue_type: "task", labels: ["needs-you"], assignee: "vale", dependencies: [] } as unknown as BeadDetail["bead"],
  comments: [{ author: "vale", text: "Unblock: approve merging the release PR.\n", created_at: "2026-12-17T10:00:00Z" }] as BeadDetail["comments"],
};

beforeEach(() => {
  app.call.mockReset();
  app.render.mockReset();
  chat.sendMessage.mockClear();
  chat.tellConcierge.mockClear();
});

const shown = async () => {
  const { inboxCardOverlay } = await import("./inboxCard");
  return inboxCardOverlay()!;
};
const buttonNamed = (el: HTMLElement, name: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name);

it("Approve on a blocked task posts the approval on the task and tells the Concierge", async () => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "bead_show" ? detail : cmd === "bead_write" ? "DROdio" : null));
  const { openInboxCard, closeInboxCard, inboxCardOverlay } = await import("./inboxCard");
  const discuss = vi.fn();
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss });
  expect(inboxCardOverlay()!.textContent).toContain("Reading the task");
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("What it needs from you"));
  const el = await shown();
  expect(el.textContent).toContain("approve merging the release PR.");
  buttonNamed(el, "Approve")!.click();
  await vi.waitFor(() => expect(chat.tellConcierge).toHaveBeenCalled());
  expect(app.call).toHaveBeenCalledWith("bead_write", { id: "p", bead: "yoke-9", write: { kind: "comment", text: "Approved. Go ahead." } });
  expect(chat.tellConcierge.mock.calls[0][1]).toContain("Approved. Go ahead.");
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("Approved. Posted on the task."));
  expect(buttonNamed(await shown(), "Approve")).toBeUndefined();
  closeInboxCard();
});

it("Approve on a question sends the approval to the agent that asked; Discuss opens the chat", async () => {
  const { openInboxCard, closeInboxCard } = await import("./inboxCard");
  const discuss = vi.fn();
  openInboxCard({ kind: "ask", item: { project: "p", projectName: "Yoke", key: "q1", at: 1, who: "vale", asker: "vale", text: "Shall I merge now?\nRecommendation: merge it." }, discuss });
  let el = await shown();
  document.body.append(el);
  expect(el.textContent).toContain("Shall I merge now?");
  expect(el.textContent).toContain("merge it.");
  buttonNamed(el, "Approve")!.focus();
  buttonNamed(el, "Approve")!.click();
  await vi.waitFor(() => expect(chat.sendMessage).toHaveBeenCalled());
  expect(chat.sendMessage.mock.calls[0][1]).toBe('@vale Approved your recommendation: "merge it". Go ahead.');
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("Approved. Sent to vale."));
  el = await shown();
  // The redraw replaced the focused button; focus stays in the card, so Escape still reaches it.
  await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Discuss"));
  // Escape closes the card and is marked handled, so the window's Escape doesn't also leave the Inbox.
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  document.activeElement!.dispatchEvent(escape);
  expect(escape.defaultPrevented).toBe(true);
  expect((await import("./inboxCard")).inboxCardOverlay()).toBeNull();
  el.remove();
  openInboxCard({ kind: "ask", item: { project: "p", projectName: "Yoke", key: "q1", at: 1, who: "vale", asker: "vale", text: "Shall I merge now?\nRecommendation: merge it." }, discuss });
  el = await shown();
  buttonNamed(el, "Discuss")!.click();
  expect(discuss).toHaveBeenCalled();
  const { inboxCardOverlay } = await import("./inboxCard");
  expect(inboxCardOverlay()).toBeNull();
  closeInboxCard();
});

it("an approval that finishes after its card was closed doesn't mark the card open now", async () => {
  const { openInboxCard, closeInboxCard, approve } = await import("./inboxCard");
  let finish!: (ok: boolean) => void;
  chat.sendMessage.mockImplementationOnce(() => new Promise<boolean>((r) => (finish = r)));
  const approved = vi.fn();
  const a = { kind: "ask" as const, item: { project: "p", projectName: "Yoke", key: "a", at: 1, who: "vale", asker: "vale", text: "Shall I merge now?" }, discuss: vi.fn(), approved };
  openInboxCard(a);
  const sent = approve(a);
  closeInboxCard();
  openInboxCard({ ...a, item: { ...a.item, key: "b", text: "Shall I deploy now?" }, approved: undefined });
  // One approval at a time: the new card's Approve waits until the first is done.
  expect(buttonNamed(await shown(), "Approve")!.disabled).toBe(true);
  finish(true);
  expect(await sent).toBe(true);
  expect(approved).toHaveBeenCalled();
  const el = await shown();
  expect(el.textContent).not.toContain("Approved.");
  expect(buttonNamed(el, "Approve")!.disabled).toBe(false);
  closeInboxCard();
});

it("a card is forgotten once the Inbox is left, and a task that can't be read says so", async () => {
  const { openInboxCard, inboxCardOverlay } = await import("./inboxCard");
  app.call.mockRejectedValueOnce(new Error("bd timed out"));
  openInboxCard({ kind: "task", news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn() });
  await vi.waitFor(() => expect(inboxCardOverlay()!.textContent).toContain("This task couldn't be read."));
  expect(buttonNamed(inboxCardOverlay()!, "Approve")).toBeUndefined();
  app.state.mode = { kind: "view" };
  expect(inboxCardOverlay()).toBeNull();
  app.state.mode = { kind: "inbox" };
  expect(inboxCardOverlay()).toBeNull();
});

it.each<[string, boolean | Error]>([["says no", false], ["throws", new Error("outbox full")]])("a task approved but not passed on to the Concierge stays listed: telling it %s", async (_, told) => {
  app.call.mockImplementation(async (cmd: string) => (cmd === "bead_show" ? detail : cmd === "bead_write" ? "DROdio" : null));
  if (told instanceof Error) chat.tellConcierge.mockRejectedValueOnce(told);
  else chat.tellConcierge.mockResolvedValueOnce(told);
  const { openInboxCard, closeInboxCard, approve } = await import("./inboxCard");
  const approved = vi.fn();
  const source = { kind: "task" as const, news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn(), approved };
  openInboxCard(source);
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("What it needs from you"));
  expect(await approve(source)).toBe(true);
  expect(approved).not.toHaveBeenCalled();
  expect((await shown()).textContent).toContain("the Concierge wasn't told");
  // Approving again only tells the Concierge: the task already has its approval.
  closeInboxCard();
  openInboxCard(source);
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("What it needs from you"));
  expect(await approve(source)).toBe(true);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "bead_write")).toHaveLength(1);
  expect(chat.tellConcierge.mock.calls.at(-1)![1]).toContain("Approved. Go ahead.");
  expect(approved).toHaveBeenCalledOnce();
  closeInboxCard();
});

it("a task blocked anew with the same ask, after an approval the Concierge missed, gets its approval posted again", async () => {
  let current = detail;
  app.call.mockImplementation(async (cmd: string) => (cmd === "bead_show" ? current : cmd === "bead_write" ? "DROdio" : null));
  chat.tellConcierge.mockResolvedValueOnce(false);
  const { openInboxCard, closeInboxCard, approve } = await import("./inboxCard");
  const source = { kind: "task" as const, news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn() };
  openInboxCard(source);
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("approve merging the release PR."));
  expect(await approve(source)).toBe(true);
  closeInboxCard();
  current = { ...detail, comments: [...detail.comments, { author: "vale", text: "Unblock: approve merging the release PR.\n", created_at: "2026-12-17T11:00:00Z" }] as BeadDetail["comments"] };
  openInboxCard(source);
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("What it needs from you"));
  expect(await approve(source)).toBe(true);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "bead_write")).toHaveLength(2);
  closeInboxCard();
});

it("a bare Unblock line the card doesn't read leaves a missed notice's approval as it was", async () => {
  let current = { ...detail, comments: [{ ...detail.comments[0], created_at: "2026-12-17T09:00:00Z" }] as BeadDetail["comments"] };
  app.call.mockImplementation(async (cmd: string) => (cmd === "bead_show" ? current : cmd === "bead_write" ? "DROdio" : null));
  chat.tellConcierge.mockResolvedValueOnce(false);
  const { openInboxCard, closeInboxCard, approve } = await import("./inboxCard");
  const source = { kind: "task" as const, news: { project: "p", id: "yoke-9", title: "Merge the release" }, discuss: vi.fn() };
  openInboxCard(source);
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("approve merging the release PR."));
  expect(await approve(source)).toBe(true);
  closeInboxCard();
  current = { ...current, comments: [...current.comments, { author: "vale", text: "Unblock:\r\n", created_at: "2026-12-17T09:30:00Z" }] as BeadDetail["comments"] };
  openInboxCard(source);
  await vi.waitFor(async () => expect((await shown()).textContent).toContain("approve merging the release PR."));
  expect(await approve(source)).toBe(true);
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "bead_write")).toHaveLength(1);
  closeInboxCard();
});
