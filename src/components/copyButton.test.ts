// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const writeText = vi.fn(async (_t: string) => {});
Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

const replyBody = "<!-- yoke:needs-answer -->\n<!-- yoke:agent-chat -->\nRun this:\n\n```sh\nnpm test\n```\n\nThen **ship** it.\n\n<!-- yoke:ticket\nsubject: Offline\nsummary: shows offline\n-->";
const reply = `_Unreviewed: its reviewer is unavailable._\n\n${replyBody}`;

async function view(text = reply) {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  app.state.projects = [p];
  chat.threads.set("p", [
    { type: "sent", id: "m1", at: 1, text: "@help why is *this* offline?", to: "p", label: "Concierge" },
    { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text },
  ]);
  return chatView(p as never);
}

async function copyFrom(btn: HTMLButtonElement) {
  btn.click();
  await vi.waitFor(() => expect(writeText).toHaveBeenCalled());
  return writeText.mock.lastCall![0];
}

describe("copy on hover", () => {
  beforeEach(() => writeText.mockClear());
  afterEach(() => vi.useRealTimers());

  it.each([
    { label: "Unreviewed", notice: "Unreviewed: its reviewer is unavailable.", tooltip: "Unreviewed: its reviewer is unavailable." },
    { label: "Shown before review", notice: "Shown before review.", tooltip: "This message appeared before any review. If a reviewer edits it, the edit will take its place here." },
  ])("keeps attention and hides $label metadata from the message body", async ({ label, notice, tooltip }) => {
    const { needsAnswer, waitingOnYou, HOST } = await import("../thread");
    const { quoteText } = await import("../replyLogic");
    const { replyQuote } = await import("./replyQuote");
    const { prepareSpeech } = await import("../speech/prepare");
    const { chat } = await import("../chat");
    const { reviewBadge } = await import("./reviewBadge");
    expect(reviewBadge("An ordinary reply.")).toBeNull();
    const text = `_${notice}_\n\n${replyBody}`;
    const el = await view(text);
    expect(needsAnswer(text)).toBe(true);
    expect(waitingOnYou(chat.threads.get("p")!, HOST, new Set())).toBe(1);
    const body = el.querySelector(".reply-body")!;
    const badge = el.querySelector(".who .review-badge");
    expect(badge?.textContent).toBe(label);
    expect(badge?.getAttribute("title")).toBe(tooltip);
    const quote = replyQuote({ id: "m1", source: "reply|m1|m1.md", from: "Concierge", text }, null);
    const copied = await copyFrom(el.querySelector<HTMLButtonElement>(".msg:not(.me) .who button.copy")!);
    const readable = [body.innerHTML, quote.textContent!, quoteText(text), copied, prepareSpeech(body).map(p => p.text).join(" ")];
    for (const surface of [el.textContent!, ...readable]) {
      expect(surface).not.toContain("<!--");
      expect(surface).not.toContain("yoke:");
    }
    for (const surface of readable) expect(surface).not.toContain(label);
  });

  it("shows a reviewer's edit as the reply, with the note and the original on its Reviewed pill", async () => {
    const { chat } = await import("../chat");
    const { chatView } = await import("./chatView");
    app.state.projects = [p];
    chat.threads.set("p", [
      { type: "sent", id: "m1", at: 1, text: "status?", to: "p", label: "Concierge" },
      { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: "_Shown before review._\n\nMerged." },
      { type: "reply", id: "m1", at: 3, file: "review-h.md", seq: null, is_final: true, text: "_Reviewer edit: it is only queued_\n\nQueued to merge.\n\n<!-- yoke:reviews m1.md -->" },
    ]);
    const el = chatView(p as never);
    const replies = el.querySelectorAll(".msg:not(.me) .reply-body");
    expect([...replies].map((r) => r.textContent!.trim())).toEqual(["Queued to merge."]);
    const badges = [...el.querySelectorAll(".who .review-badge")];
    expect(badges.map((b) => b.textContent)).toEqual(["Reviewed"]);
    expect(badges[0].getAttribute("title")).toBe("Reviewer’s note: it is only queued\n\nOriginal reply:\nMerged.");
    expect(badges[0].getAttribute("tabindex")).toBe("0");
    expect(badges[0].getAttribute("aria-description")).toBe(badges[0].getAttribute("title"));
    expect(await copyFrom(el.querySelector<HTMLButtonElement>(".msg:not(.me) .who button.copy")!)).toBe("Queued to merge.");
  });

  it("strips the hidden yoke markers from a reply's Markdown source", async () => {
    const { copyableReply } = await import("./copyButton");
    expect(copyableReply(reply)).toBe("Run this:\n\n```sh\nnpm test\n```\n\nThen **ship** it.");
    expect(copyableReply("plain")).toBe("plain");
  });

  it("copies the viewer's own message as typed", async () => {
    const el = await view();
    const btn = el.querySelector<HTMLButtonElement>(".msg.me .bubble button.copy")!;
    expect(btn.getAttribute("aria-label")).toBe("Copy message");
    expect(await copyFrom(btn)).toBe("@help why is *this* offline?");
  });

  it("copies an agent's reply as Markdown, without its markers, from beside the timestamp", async () => {
    const el = await view();
    const btn = el.querySelector<HTMLButtonElement>(".msg:not(.me) .who button.copy")!;
    expect(await copyFrom(btn)).toBe("Run this:\n\n```sh\nnpm test\n```\n\nThen **ship** it.");
  });

  it("copies just the code from a code block's own button", async () => {
    const el = await view();
    const block = el.querySelector(".code-block")!;
    expect(block.querySelector("pre")!.textContent).toBe("npm test");
    const btn = block.querySelector<HTMLButtonElement>("button.copy")!;
    expect(btn.getAttribute("aria-label")).toBe("Copy code");
    expect(await copyFrom(btn)).toBe("npm test");
  });

  it("says 'Copy failed' when the clipboard refuses or is missing", async () => {
    const el = await view();
    const btn = el.querySelector<HTMLButtonElement>(".msg.me button.copy")!;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    writeText.mockRejectedValueOnce(new Error("denied"));
    btn.click();
    await vi.waitFor(() => expect(btn.getAttribute("aria-label")).toBe("Copy failed"));
    expect(btn.classList.contains("failed")).toBe(true);
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    try {
      const again = (await view()).querySelector<HTMLButtonElement>(".msg.me button.copy")!;
      expect(() => again.click()).not.toThrow();
      await vi.waitFor(() => expect(again.dataset.tip).toBe("Copy failed"));
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      error.mockRestore();
    }
  });

  it("shows a check and 'Copied' for 1.5 s, then goes back", async () => {
    const el = await view();
    const btn = el.querySelector<HTMLButtonElement>(".msg.me button.copy")!;
    vi.useFakeTimers();
    btn.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(btn.classList.contains("copied")).toBe(true);
    expect(btn.getAttribute("aria-label")).toBe("Copied");
    expect(btn.dataset.tip).toBe("Copied");
    expect(btn.querySelector("path")!.getAttribute("d")).toBe("M20 6 9 17l-5-5");
    vi.advanceTimersByTime(1499);
    expect(btn.classList.contains("copied")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(btn.classList.contains("copied")).toBe(false);
    expect(btn.getAttribute("aria-label")).toBe("Copy message");
    expect(btn.querySelector("rect")).not.toBeNull();
  });

  it("does nothing once the page is gone, whether its check was due to go or the copy had yet to answer", async () => {
    const { copyButton } = await import("./copyButton");
    vi.useFakeTimers();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const copied = copyButton(() => "one", "Copy one");
    copied.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(copied.getAttribute("aria-label")).toBe("Copied");
    let refuse!: (e: Error) => void;
    writeText.mockImplementationOnce(() => new Promise((_, no) => (refuse = no)));
    const waiting = copyButton(() => "two", "Copy two");
    waiting.click();
    await vi.advanceTimersByTimeAsync(0);
    // As a test file's environment is torn down: what was scheduled still runs, with no page to draw on.
    vi.stubGlobal("document", undefined);
    try {
      expect(() => vi.advanceTimersByTime(1500)).not.toThrow();
      refuse(new Error("denied"));
      await vi.advanceTimersByTimeAsync(1500);
      expect([copied, waiting].map((b) => b.getAttribute("aria-label"))).toEqual(["Copied", "Copy two"]);
    } finally {
      vi.unstubAllGlobals();
      error.mockRestore();
    }
  });
});
