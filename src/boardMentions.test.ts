// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import type { Project } from "./logic";
import { room, beads } from "./boardTestFixtures";

afterEach(() => stopBoard());

const said = (text: string) => ({ text, snippet: text, parts: [{ kind: "text" as const, text }] });

describe("a card's 'Mentioned in chat' list", () => {
  const two = [beads[0], { ...beads[0], id: "demo-9", title: "Another" }];
  const mentions = (id: string) =>
    id === "demo-1"
      ? [
          { key: "m2#0", who: "AD", at: Date.UTC(2026, 11, 12, 18), ...said("Filed demo-1 for the blue button.") },
          { key: "m1", who: "Sam", at: Date.UTC(2026, 11, 12, 17), ...said("is demo-1 done?") },
        ]
      : [];

  it("picks up a message that names the open card while it's open, keeping the list open and focused", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const proj: Project = { id: "mh", name: "Yoke", folder: "/work/yoke", kitchen: { host: "local", name: "kitchen" } };
      const found = [{ key: "m1", who: "Sam", at: Date.UTC(2026, 11, 12, 17), ...said("is demo-1 done?") }];
      const links = { mentions: (id: string) => (id === "demo-1" ? [...found] : []), show: vi.fn() };
      const call = vi.fn(async (cmd: string) => {
        if (cmd === "beads_list") return [beads[0]];
        if (cmd === "bead_show") return { bead: { ...beads[0] }, comments: [] };
        throw new Error(cmd);
      });
      const el = boardView(proj, call as never, false, undefined, undefined, links);
      document.body.append(el);
      await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
      await openBead("demo-1");
      await vi.waitFor(() => expect(el.querySelector(".drawer .mentions-toggle")?.textContent).toBe("Mentioned in chat (1)"));
      el.querySelector<HTMLButtonElement>(".drawer .mentions-toggle")!.click();
      // A reply naming the card arrives; the app re-renders and asks for the board again.
      found.unshift({ key: "m2#0", who: "AD", at: Date.UTC(2026, 11, 12, 18), ...said("Filed demo-1.") });
      expect(boardView(proj, call as never, false, undefined, undefined, links)).toBe(el);
      await vi.advanceTimersByTimeAsync(9000);
      const toggle = el.querySelector<HTMLButtonElement>(".drawer .mentions-toggle")!;
      expect(toggle.textContent).toBe("Mentioned in chat (2)");
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(toggle);
      expect([...el.querySelectorAll(".drawer .mentions-list .snippet")].map((n) => n.textContent)).toEqual(["Filed task-1 P1.", "is task-1 P1 done?"]);
      // Unchanged mentions leave the panel as it is.
      const panel = el.querySelector(".drawer");
      boardView(proj, call as never, false, undefined, undefined, links);
      expect(el.querySelector(".drawer")).toBe(panel);
      // Focus on a message stays on that message through the next redraw.
      el.querySelector<HTMLElement>('.drawer .mentions-list [data-msg="m1"]')!.focus();
      found.unshift({ key: "m3", who: "Sam", at: Date.UTC(2026, 11, 12, 19), ...said("demo-1 again") });
      boardView(proj, call as never, false, undefined, undefined, links);
      expect(el.querySelector(".drawer .mentions-toggle")!.textContent).toBe("Mentioned in chat (3)");
      expect((document.activeElement as HTMLElement).dataset.msg).toBe("m1");
    } finally {
      vi.useRealTimers();
      document.body.replaceChildren();
    }
  });

  it("keeps focus on the same mention control across chat-only redraws", async () => {
    const found = [{ key: "m1", who: "Sam", at: 1, ...said("is demo-1 done?") }];
    const links = { mentions: () => found, show: vi.fn() };
    const call = vi.fn(async () => two) as never;
    const el = boardView(room, call, true, undefined, undefined, links);
    const { keepingFocus } = await import("./dom");
    const host = document.createElement("div");
    host.append(el);
    document.body.append(host);
    const redraw = async () => {
      keepingFocus(() => {
        const main = document.createElement("main");
        main.append(boardView(room, call, true, undefined, undefined, links));
        host.replaceChildren(main);
      });
      await Promise.resolve();
    };
    try {
      await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
      await openBead("demo-1");
      el.querySelector<HTMLButtonElement>(".mentions-toggle")!.click();
      const jump = el.querySelector<HTMLButtonElement>(".mention-jump")!;
      jump.focus();
      expect(document.activeElement).toBe(jump);
      found.unshift({ key: 'm2#"quoted"', who: "AD", at: 2, ...said("Filed demo-1.") });
      await redraw();
      const sameMessage = [...el.querySelectorAll<HTMLButtonElement>(".mention-jump")].find((button) => button.closest("li")?.querySelector(".who b")?.textContent === "Sam");
      expect(sameMessage).not.toBe(jump);
      expect(sameMessage).toBeDefined();
      expect(document.activeElement).toBe(sameMessage);
      const expand = el.querySelector<HTMLButtonElement>('.mention-expand[data-msg="m1"]')!;
      expand.click();
      expand.focus();
      found[1] = { ...found[1], ...said("is demo-1 done now?") };
      await redraw();
      expect(document.activeElement).toBe(el.querySelector('.mention-expand[data-msg="m1"]'));
      expect(document.activeElement?.getAttribute("aria-expanded")).toBe("true");
      // The next keyboard activation still targets the same original message.
      el.querySelector<HTMLButtonElement>('.mention-jump[data-msg="m1"]')!.click();
      expect(links.show).toHaveBeenCalledWith("m1");
      el.querySelector<HTMLButtonElement>('.mention-jump[data-msg="m1"]')!.focus();
      found[0] = { ...found[0], ...said("Filed demo-1 again.") };
      const pending = redraw();
      const close = el.querySelector<HTMLButtonElement>(".drawer button.close")!;
      close.focus();
      await pending;
      expect(document.activeElement).toBe(close);
    } finally {
      host.remove();
    }
  });

  it("keeps a contextual accessible name while expanding and collapsing a mention", async () => {
    const el = boardView(room, vi.fn(async () => two) as never, true, undefined, undefined, { mentions, show: vi.fn() });
    document.body.append(el);
    try {
      await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
      await openBead("demo-1");
      el.querySelector<HTMLButtonElement>(".mentions-toggle")!.click();
      const expand = el.querySelector<HTMLButtonElement>('.mention-expand[data-msg="m1"]')!;
      const label = expand.getAttribute("aria-label");
      expect(label).toBe(`Message from Sam: ${expand.textContent}`);
      expect(label).toContain(expand.textContent);
      const body = document.getElementById(expand.getAttribute("aria-controls")!)!;
      expect(body).not.toBeNull();
      expect(body.hidden).toBe(true);
      expand.click();
      expect(expand.getAttribute("aria-label")).toBe(label);
      expect(label).toContain(expand.textContent);
      expect(expand.getAttribute("aria-expanded")).toBe("true");
      expect(body.hidden).toBe(false);
      expand.click();
      expect(expand.getAttribute("aria-label")).toBe(label);
      expect(expand.getAttribute("aria-expanded")).toBe("false");
      expect(body.hidden).toBe(true);
    } finally {
      el.remove();
    }
  });

  it("expands a message in place, with a separate msg control to show it in chat", async () => {
    const show = vi.fn();
    const el = boardView(room, vi.fn(async () => two) as never, true, undefined, undefined, { mentions, show });
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
    await openBead("demo-1");
    const toggle = el.querySelector<HTMLButtonElement>(".drawer .mentions-toggle")!;
    expect(toggle.textContent).toBe("Mentioned in chat (2)");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(el.querySelector(".drawer .mentions-list")).toBeNull();
    document.body.append(el);
    try {
      toggle.click();
      expect(document.activeElement?.classList.contains("mentions-toggle")).toBe(true);
    } finally {
      el.remove();
    }
    const items = [...el.querySelectorAll<HTMLButtonElement>(".drawer .mentions-list .mention-expand")];
    expect(items.map((b) => b.querySelector(".snippet")?.textContent)).toEqual(["Filed task-1 P1 for the blue button.", "is task-1 P1 done?"]);
    expect(items[1].closest("li")!.querySelector(".who b")?.textContent).toBe("Sam");
    expect(el.querySelector(".drawer .mentions-toggle")!.getAttribute("aria-expanded")).toBe("true");
    items[1].click();
    expect(show).not.toHaveBeenCalled();
    expect(items[1].getAttribute("aria-expanded")).toBe("true");
    const entry = items[1].closest("li")!;
    expect(entry.querySelector(".mention-full")?.textContent).toContain("is task-1 P1 done?");
    expect(entry.querySelector(".mention-full .pill-id")?.textContent).toBe("task-1");
    const jump = entry.querySelector<HTMLButtonElement>(".mention-jump")!;
    expect(jump.textContent).toBe("msg-m1");
    expect(jump.classList.contains("msg-pill")).toBe(true);
    expect(entry.previousElementSibling?.querySelector(".mention-jump")?.textContent).toBe("msg-m2");
    jump.click();
    expect(show).toHaveBeenCalledWith("m1");
    // Another card starts collapsed, and says when nothing names it.
    await openBead("demo-9");
    expect(el.querySelector(".drawer .mentions-toggle")).toBeNull();
    expect(el.querySelector(".drawer .mentions-none")?.textContent).toBe("Mentions: 0");
    await openBead("demo-1");
    expect(el.querySelector(".drawer .mentions-list")).toBeNull();
  });

  it("expands beyond the snippet and keeps full Markdown across chat-only updates", async () => {
    const { beadMentions } = await import("./thread");
    const text = `demo-1: ${"context ".repeat(40)}\n\n**Full ending**\n\n- final item`;
    const turn = { id: "m1", at: 1, text, label: "AD", author: { kind: "host", id: "h", name: "Sam", role: "host" }, replies: [] };
    let found = beadMentions([turn as never], "demo-1");
    const el = boardView(room, vi.fn(async () => two) as never, true, undefined, undefined, { mentions: () => found, show: vi.fn() });
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
    await openBead("demo-1");
    el.querySelector<HTMLButtonElement>(".mentions-toggle")!.click();
    el.querySelector<HTMLButtonElement>(".mention-expand")!.click();
    expect(el.querySelector(".mention-full strong")?.textContent).toBe("Full ending");
    expect(el.querySelector(".mention-full li")?.textContent).toBe("final item");
    found = beadMentions([{ ...turn, text: text.replace("Full ending", "Updated ending") } as never], "demo-1");
    boardView(room, vi.fn(async () => two) as never, true, undefined, undefined, { mentions: () => found, show: vi.fn() });
    expect(el.querySelector(".mention-full strong")?.textContent).toBe("Updated ending");
    expect(el.querySelector(".mention-expand")?.getAttribute("aria-expanded")).toBe("true");
    el.querySelector<HTMLButtonElement>(".mention-expand")!.click();
    expect(el.querySelector<HTMLElement>(".mention-full")?.hidden).toBe(true);
  });

  it("cuts a snippet between words, so a message id at either end is whole or left out", async () => {
    const { beadMentions } = await import("./thread");
    const id = "msg-01MA2CSVRDAWBZXA3Z73HBXX4N";
    const ids = (snippet: string) => snippet.match(/\S*sg-01MA\S*/g) ?? [];
    // The 40 characters before demo-1 and the 110 after its start land at every point of an id.
    for (let gap = 0; gap <= 80; gap++) {
      const between = "y".repeat(gap % 5) + " so".repeat(Math.floor(gap / 5));
      const text = `${"word ".repeat(12)}answers ${id} ${between} then demo-1 ${"z".repeat(gap % 7)} is next, and ${id} again ${"tail ".repeat(20)}`;
      const [found] = beadMentions([{ id: "m1", at: 1, text, label: "AD", author: { kind: "host", id: "h", name: "Sam", role: "host" }, replies: [] } as never], "demo-1");
      expect(found.snippet).toContain("demo-1");
      for (const seen of ids(found.snippet)) expect(seen.replace(/^…/, "").replace(/[^\w-]+$/, "")).toBe(id);
    }
  });

  it("leaves out a long run with no spaces beside the id rather than cutting into it", async () => {
    const { beadMentions } = await import("./thread");
    const snippet = (text: string) =>
      beadMentions([{ id: "m1", at: 1, text, label: "AD", author: { kind: "host", id: "h", name: "Sam", role: "host" }, replies: [] } as never], "demo-1")[0].snippet;
    const path = "/Users/sam/Projects/app/" + "nested/".repeat(20) + "build.log";
    const url = "https://example.com/" + "a".repeat(150);
    // The words cut to the id itself; the row's expand control shows the whole message.
    expect(snippet(`${path} demo-1 ${url}`)).toBe("…demo-1…");
    expect(snippet(`see ${path} demo-1 ${url}`)).toBe("…demo-1…");
    // A run that fits keeps its place beside the id, whole.
    expect(snippet(`see build.log demo-1 at ${url}`)).toBe("see build.log demo-1 at…");
  });

  it("draws each message's Markdown, not its markers, and the board's ids as pills inside the row", async () => {
    const { beadMentions } = await import("./thread");
    const found = beadMentions([{ id: "m1", at: 1, text: "**Filed:** demo-1 and demo-9, run `npm test`; demo-404 isn't one.", label: "AD", author: { kind: "host", id: "h", name: "Sam", role: "host" }, replies: [] } as never], "demo-1");
    const el = boardView(room, vi.fn(async () => two) as never, true, undefined, undefined, { mentions: () => found, show: vi.fn() });
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
    await openBead("demo-1");
    el.querySelector<HTMLButtonElement>(".drawer .mentions-toggle")!.click();
    const snippet = el.querySelector(".drawer .mentions-list .snippet")!;
    expect(snippet.textContent).toBe("Filed: task-1 P1 and task-9 P1, run npm test; demo-404 isn't one.");
    expect(snippet.querySelector("strong")?.textContent).toBe("Filed:");
    expect(snippet.querySelector("code")?.textContent).toBe("npm test");
    const pills = [...snippet.querySelectorAll(".bead-pill")];
    expect(pills.map((p) => p.querySelector(".pill-id")?.textContent)).toEqual(["task-1", "task-9"]);
    expect(pills[0].querySelector(".dot")).not.toBeNull();
    // The row is the one button: nothing clickable inside it.
    expect(snippet.querySelector("button, a")).toBeNull();
  });
});

it("shows the message's images above its mention and updates them when only chat changes", async () => {
  const { beadMentions } = await import("./thread");
  const picture = "data:image/png;base64,aGVsbG8=";
  const turn = { id: "m1", at: 1, text: `**Choose** demo-1. Yoke msg 01M9MAJBPEPKKS6V7RJBGMYF46\n\n![A](${picture})`, label: "AD", author: { kind: "host", id: "h", name: "Sam", role: "host" }, replies: [] };
  let found = beadMentions([turn as never], "demo-1");
  const links = { mentions: () => found, show: vi.fn() };
  const call = vi.fn(async () => beads) as never;
  const el = boardView(room, call, true, undefined, undefined, links);
  document.body.append(el);
  try {
    await vi.waitFor(() => expect(el.querySelector('[data-bead-id="demo-1"]')).not.toBeNull());
    await openBead("demo-1");
    el.querySelector<HTMLButtonElement>(".mentions-toggle")!.click();
    const entry = el.querySelector(".mentions-list li")!;
    expect(entry.firstElementChild?.classList.contains("mention-media")).toBe(true);
    expect(entry.querySelector("img")?.getAttribute("src")).toBe(picture);
    expect(entry.querySelector("strong")?.textContent).toBe("Choose");
    expect(entry.querySelector(".snippet .msg-pill")?.textContent).toBe("msg-BGMYF46");
    expect(entry.querySelector(".mention-expand button")).toBeNull();
    expect(entry.querySelector(".snippet .msg-pill")?.getAttribute("aria-label")).toContain("01M9MAJBPEPKKS6V7RJBGMYF46");
    expect(entry.querySelector(".snippet .task-id-pill .prio")?.textContent).toBe("P1");
    entry.querySelector<HTMLButtonElement>(".mention-expand")!.click();
    const message = entry.querySelector<HTMLButtonElement>(".mention-full button.msg-pill")!;
    expect(message.textContent).toBe("msg-BGMYF46");
    message.click();
    expect(links.show).toHaveBeenCalledWith("01M9MAJBPEPKKS6V7RJBGMYF46");

    entry.querySelector<HTMLButtonElement>(".message-image")!.click();
    expect(document.querySelector(".image-dialog img")?.getAttribute("src")).toBe(picture);
    document.querySelector<HTMLButtonElement>(".image-dialog button")!.click();
    found = beadMentions([{ ...turn, text: `**Choose** demo-1\n\n![B](${picture})` } as never], "demo-1");
    boardView(room, call, true, undefined, undefined, links);
    expect(el.querySelector(".mention-media img")?.getAttribute("alt")).toBe("B");
  } finally { el.remove(); document.querySelector(".image-scrim")?.remove(); }
});
