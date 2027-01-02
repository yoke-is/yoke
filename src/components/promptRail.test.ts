// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ago, currentPrompt, lineLength, placeDots, promptRail, stepTarget, type RailPrompt } from "./promptRail";
import { textBox } from "../voice/textBox";

describe("dot placement", () => {
  it("places each prompt by its share of the thread, on a rail the view's height", () => {
    expect(placeDots([0, 1000, 3000], 4000, 400)).toEqual([
      { y: 0, first: 0, last: 0 },
      { y: 100, first: 1, last: 1 },
      { y: 300, first: 2, last: 2 },
    ]);
  });

  it("merges dots nearer than 6 px into one cluster", () => {
    // 0, 5, 10.5, 12.5 px: the first two merge; 10.5 is 10.5 px from the cluster's dot.
    expect(placeDots([0, 50, 105, 125], 4000, 400)).toEqual([
      { y: 0, first: 0, last: 1 },
      { y: 10.5, first: 2, last: 3 },
    ]);
  });

  it("keeps 150 prompts on the rail, every dot at least 6 px from the next", () => {
    const tops = Array.from({ length: 150 }, (_, i) => i * 300);
    const dots = placeDots(tops, 150 * 300, 600);
    expect(dots[0].first).toBe(0);
    expect(dots[dots.length - 1].last).toBe(149);
    for (let i = 1; i < dots.length; i++) {
      expect(dots[i].y - dots[i - 1].y).toBeGreaterThanOrEqual(6);
      expect(dots[i].first).toBe(dots[i - 1].last + 1);
    }
    expect(dots.length).toBeLessThan(150);
  });

  it("the current prompt follows the scrollbar reading place through the view", () => {
    const tops = [0, 500, 900, 1300];
    expect(currentPrompt(tops, 0, 300, 2000)).toBe(0);
    expect(currentPrompt(tops, 450, 300, 2000)).toBe(1);
    expect(currentPrompt(tops, 484, 300, 2000)).toBe(1);
    expect(currentPrompt(tops, 1700, 300, 2000)).toBe(3);
  });

  it("says how long ago", () => {
    expect(ago(10_000)).toBe("just now");
    expect(ago(5 * 60_000)).toBe("5 min ago");
    expect(ago(3 * 3_600_000)).toBe("3 h ago");
    expect(ago(3 * 86_400_000)).toBe("3 d ago");
  });
});

describe("line length", () => {
  it("grows with the text, from the shortest line to the longest", () => {
    expect(lineLength(0)).toBe(4);
    expect(lineLength(1)).toBeGreaterThan(4);
    const lens = [10, 40, 200, 800, 2000].map((n) => lineLength(n));
    for (let i = 1; i < lens.length; i++) expect(lens[i]).toBeGreaterThan(lens[i - 1]);
    expect(lens[lens.length - 1]).toBe(20);
  });

  it("caps a huge message at the longest line", () => {
    expect(lineLength(50_000)).toBe(20);
  });

  it("on a log scale, keeps short prompts apart and one huge one from dwarfing them", () => {
    // A 40-character prompt draws past half the longest line, not a sliver of it.
    expect(lineLength(40)).toBeGreaterThan(11);
    // Ten times the text draws well under twice the tick.
    expect(lineLength(400)).toBeLessThan(1.5 * lineLength(40));
  });
});

describe("the rail", () => {
  let thread: HTMLElement;
  let prompts: RailPrompt[];
  let reads = 0;
  /** Each measure of the thread or a prompt, and each redraw of the rail's line, in order. */
  let steps: string[] = [];

  // 100 prompts 400 px apart in a 40 000 px thread, seen 400 px at a time.
  beforeEach(() => {
    document.body.replaceChildren();
    thread = document.createElement("div");
    let top = 0;
    Object.defineProperty(thread, "scrollHeight", { get: () => (steps.push("measure"), 40_000) });
    Object.defineProperty(thread, "clientHeight", { get: () => (steps.push("measure"), 400) });
    Object.defineProperty(thread, "scrollTop", { get: () => (steps.push("measure"), top), set: (v: number) => (top = Math.max(0, Math.min(v, 40_000 - 400))) });
    prompts = Array.from({ length: 100 }, (_, i) => {
      const el = document.createElement("div");
      Object.defineProperty(el, "offsetTop", { get: () => (steps.push("measure"), reads++, i * 400) });
      thread.append(el);
      return { el, text: `prompt ${i}\nsecond line`, at: Date.now() - 120_000, who: i % 2 ? "You" : "Ada" };
    });
    document.body.append(thread);
  });

  const mount = () => {
    const r = promptRail(thread, prompts);
    document.body.append(r.el);
    r.layout();
    return r.el;
  };
  const pointer = (el: HTMLElement, type: string, y: number) => el.dispatchEvent(new PointerEvent(type, { clientY: y, bubbles: true }));

  it("moves the thumb continuously within one message and keeps its reading tick separate", () => {
    const rail = mount();
    const position = () => parseFloat(rail.querySelector<HTMLElement>("i.cur")!.style.top);
    thread.scrollTop = 20_000;
    thread.dispatchEvent(new Event("scroll"));
    const first = position();
    thread.scrollTop += 20;
    thread.dispatchEvent(new Event("scroll"));
    expect(position()).toBeGreaterThan(first);
    expect(position() - first).toBeCloseTo(20 / 39_600 * 400);
    expect(rail.querySelector("i.reading")).not.toBe(rail.querySelector("i.cur"));
  });

  it("drags the thumb without jumping from its grabbed position", () => {
    const rail = mount();
    thread.scrollTop = 20_000;
    thread.dispatchEvent(new Event("scroll"));
    const thumb = rail.querySelector<HTMLElement>("i.cur")!;
    const y = parseFloat(thumb.style.top);
    pointer(thumb, "pointerdown", y + 2);
    pointer(rail, "pointermove", y + 12);
    expect(thread.scrollTop).toBeCloseTo(20_000 + 10 / 400 * 39_600);
    pointer(rail, "pointerup", y + 12);
  });

  it("still scrolls a conversation whose messages have no prompt ticks", () => {
    const r = promptRail(thread, []);
    document.body.append(r.el);
    r.layout();
    const thumb = r.el.querySelector<HTMLElement>("i.cur")!;
    expect(thumb.hidden).toBe(false);
    expect(r.el.querySelector<HTMLElement>("i.reading")!.hidden).toBe(true);
    pointer(thumb, "pointerdown", 0);
    pointer(r.el, "pointermove", 100);
    expect(thread.scrollTop).toBe(9900);
    pointer(r.el, "pointerup", 100);
  });

  it("keeps nearby questions separately pressable and edge marks inside the rail", () => {
    const r = promptRail(thread, []);
    const close = document.createElement("div");
    Object.defineProperty(close, "offsetTop", { get: () => 4080 });
    r.update([], [
      { el: "start", label: "earlier", open: () => {} },
      { el: prompts[10].el, label: "question", open: () => {} },
      { el: close, label: "mention", mention: true, open: () => {} },
      { el: "end", label: "later", open: () => {} },
    ]);
    r.layout();
    const marks = [...r.el.querySelectorAll<HTMLElement>(".rail-answer")];
    expect(parseFloat(marks[2].style.top) - parseFloat(marks[1].style.top)).toBeGreaterThanOrEqual(16);
    expect(parseFloat(marks[0].style.top)).toBeGreaterThanOrEqual(8);
    expect(parseFloat(marks[3].style.top)).toBeLessThanOrEqual(392);
  });

  it("reaches the end continuously and reads the latest message in a short scrollable chat", () => {
    const short = document.createElement("div");
    Object.defineProperty(short, "scrollHeight", { get: () => 600 });
    Object.defineProperty(short, "clientHeight", { get: () => 400 });
    const r = promptRail(short, prompts.slice(0, 2));
    r.layout();
    short.scrollTop = 200;
    short.dispatchEvent(new Event("scroll"));
    expect(parseFloat(r.el.querySelector<HTMLElement>("i.cur")!.style.top)).toBe(400);
    expect(currentPrompt([0, 300, 500], 200, 400, 600)).toBe(2);
  });

  it("steps past reached prompts in both directions when the browser truncates scroll offsets", () => {
    const short = document.createElement("div");
    let scrollTop = 0;
    Object.defineProperty(short, "scrollHeight", { get: () => 1500 });
    Object.defineProperty(short, "clientHeight", { get: () => 800 });
    Object.defineProperty(short, "scrollTop", {
      get: () => scrollTop,
      set: (top: number) => { scrollTop = Math.trunc(Math.max(0, Math.min(top, 700))); },
    });
    const tops = [0, 1000, 1200];
    const entries = tops.map((top) => {
      const el = document.createElement("div");
      Object.defineProperty(el, "offsetTop", { get: () => top });
      short.append(el);
      return { el, text: `Message at ${top}`, at: 0, who: "You" };
    });
    document.body.append(short);
    const rail = promptRail(short, entries);
    document.body.append(rail.el);
    rail.layout();
    const key = (name: string) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: name, altKey: true, bubbles: true }));
    const tick = () => parseFloat(rail.el.querySelector<HTMLElement>("i.reading")!.style.top);
    key("ArrowDown");
    expect(short.scrollTop).toBe(466);
    expect(tick()).toBeCloseTo(1000 / 1500 * 800);
    key("ArrowDown");
    expect(short.scrollTop).toBe(560);
    expect(tick()).toBe(640);
    key("ArrowUp");
    expect(short.scrollTop).toBe(466);
    expect(tick()).toBeCloseTo(1000 / 1500 * 800);
    key("ArrowUp");
    expect(short.scrollTop).toBe(0);
    expect(tick()).toBe(0);
  });

  it("keeps the grab offset when a colored mark covers the thumb", () => {
    const r = promptRail(thread, prompts);
    document.body.append(r.el);
    r.update(prompts, [{ el: prompts[50].el, label: "question", open: () => {} }]);
    thread.scrollTop = 20_000;
    r.layout();
    const thumb = r.el.querySelector<HTMLElement>("i.cur")!;
    const y = parseFloat(thumb.style.top);
    thumb.getBoundingClientRect = () => ({ left: -4, right: 4, top: y - 4, bottom: y + 4, width: 8, height: 8 } as DOMRect);
    const tick = r.el.querySelector<HTMLElement>(".rail-answer")!;
    pointer(tick, "pointerdown", y + 2);
    pointer(r.el, "pointermove", y + 12);
    expect(thread.scrollTop).toBeCloseTo(20_000 + 10 / 400 * 39_600);
    pointer(r.el, "pointerup", y + 12);
  });

  it("previews a prompt's words without its Markdown marks", () => {
    prompts[0].text = "## Testing (ignore)\n> **A. The agent**";
    const el = mount();
    pointer(el, "pointermove", 0);
    expect(document.querySelector(".rail-text")?.textContent).toBe("Testing (ignore)\nA. The agent");
    prompts[0].text = 'run `find -name "*.ts" -o -name "*.rs"`';
    pointer(el, "pointerleave", 0);
    pointer(el, "pointermove", 0);
    expect(document.querySelector(".rail-text")?.textContent).toBe('run find -name "*.ts" -o -name "*.rs"');
  });

  it("draws each tick in its writer's colour, and an equal length of each where writers share one", () => {
    // 100 messages on 400 px: every tick stands for two, 4 px apart.
    prompts = prompts.map((p, i) => ({ ...p, colour: i < 2 ? "#7c3aed" : i === 2 ? "#0284c7" : i === 3 ? "var(--ok)" : undefined }));
    const ticks = [...mount().querySelectorAll<HTMLElement>(".rail-line i")].map((e) => e.style.getPropertyValue("--tick"));
    expect(ticks.slice(0, 3)).toEqual(["#7c3aed", "linear-gradient(to right, #0284c7 0% 50%, var(--ok) 50% 100%)", "var(--faint)"]);
  });

  it("gives an agent's answer a tick and its card, wherever it comes in the list, but steps and marks only what people asked", () => {
    const answer = { ...prompts[10], text: "All done", who: "AD", colour: "var(--ok)", answer: true };
    // Two asks at the top and at message 20's place, and the answer between them, given last.
    prompts = [prompts[0], prompts[20], answer];
    const el = mount();
    const ticks = [...el.querySelectorAll<HTMLElement>(".rail-line i:not(.cur):not(.reading)")];
    const reading = el.querySelector<HTMLElement>("i.reading")!;
    expect(ticks.map((e) => e.style.getPropertyValue("--tick"))).toEqual(["var(--faint)", "var(--ok)", "var(--faint)"]);
    pointer(el, "pointermove", parseFloat(ticks[1].style.top));
    expect(el.querySelector(".rail-card")!.textContent).toContain("All done");
    thread.scrollTop = 4_000;
    thread.dispatchEvent(new Event("scroll"));
    expect(reading.style.top).toBe(ticks[0].style.top);
    expect(reading.style.getPropertyValue("--tick")).toBe("var(--faint)");
    thread.scrollTop = 0;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true }));
    expect(thread.scrollTop).toBeCloseTo(8_000 / 40_000 * 39_600);
  });

  it("measures everything before it writes, and nothing when told of a place to go back to", () => {
    const r = promptRail(thread, prompts);
    document.body.append(r.el);
    const line = r.el.querySelector<HTMLElement>(".rail-line")!;
    const write = line.replaceChildren.bind(line);
    line.replaceChildren = (...nodes) => { steps.push("write"); write(...nodes); };
    steps = [];
    r.back({ el: prompts[3].el, at: Date.now(), stay: 1_000, fade: 1_000, open: () => {} });
    r.back(null);
    expect(steps).toEqual([]);
    r.layout();
    expect(steps.filter((s) => s === "write")).toHaveLength(1);
    expect(steps.at(-1)).toBe("write");
    // The dot of the prompt being read still shows, from what was measured.
    expect(line.querySelectorAll("i.cur")).toHaveLength(1);
  });

  it("ends the line at its lowest mark only near the end of the chat, and runs it past one far up", () => {
    // The chat is 100 views tall, so a message's place on the 400 px rail is a hundredth of its place there.
    const at = (top: number, answer?: number) => {
      const place = (y: number) => {
        const el = document.createElement("div");
        Object.defineProperty(el, "offsetTop", { get: () => y * 100 });
        return el;
      };
      const r = promptRail(thread, []);
      r.update([{ el: place(top), text: "hello", at: 0, who: "Ada" }], answer === undefined ? [] : [{ el: place(answer), label: "Needs you", open: () => {} }]);
      r.layout();
      return r.el.querySelector<HTMLElement>(".rail-line")!.style.getPropertyValue("--rail-end");
    };
    expect(at(120)).toBe("");
    expect(at(331)).toBe("");
    expect(at(332)).toBe("328px");
    expect(at(360)).toBe("356px");
    // A waiting question's mark counts as one too, near the end or not.
    expect(at(40, 120)).toBe("");
    expect(at(40, 360)).toBe("356px");
  });

  it("draws clustered ticks plus a continuous thumb and an unclustered reading tick", () => {
    const rail = mount();
    const dots = rail.querySelectorAll<HTMLElement>(".rail-line i:not(.cur):not(.reading)");
    // 100 prompts 4 px apart on the rail: pairs merge into clusters.
    expect(dots.length).toBe(50);
    expect(rail.querySelectorAll(".rail-line i.cluster").length).toBe(50);
    expect(rail.querySelector(".rail-line i.cur")).not.toBe(dots[0]);
    expect(rail.querySelector("i.reading")).not.toBeNull();
    thread.scrollTop = 20_000;
    thread.dispatchEvent(new Event("scroll"));
    expect(parseFloat(rail.querySelector<HTMLElement>(".rail-line i.cur")!.style.top)).toBeCloseTo(20_000 / 39_600 * 400);
  });

  it("draws a tick per dot as long as its longest prompt, and no snippet labels", () => {
    prompts[0].text = "x".repeat(2000);
    prompts[1].text = "";
    prompts[2].text = "x".repeat(40);
    prompts[3].text = "x".repeat(40);
    const rail = mount();
    const lines = rail.querySelectorAll<HTMLElement>(".rail-line i");
    // Prompts 0–1 share the first dot, 2–3 the second.
    expect(lines[0].title).toBe("2 messages");
    expect(lines[1].title).toBe("2 messages");
    expect(parseFloat(lines[1].style.top)).toBeCloseTo(800 / 40_000 * 400);
    expect(lines[0].style.getPropertyValue("--len")).toBe("20px");
    expect(lines[1].style.getPropertyValue("--len")).toBe(`${lineLength(40)}px`);
    expect(rail.querySelector(".rail-labels")).toBeNull();
  });

  it("darkens the line under the pointer, and only that one", () => {
    const rail = mount();
    pointer(rail, "pointermove", 105);
    const hot = rail.querySelectorAll<HTMLElement>(".rail-line i.hot");
    expect(hot.length).toBe(1);
    expect(parseFloat(hot[0].style.top)).toBeCloseTo(10_400 / 40_000 * 400);
    pointer(rail, "pointermove", 200);
    expect(rail.querySelectorAll(".rail-line i.hot").length).toBe(1);
    expect(parseFloat(rail.querySelector<HTMLElement>(".rail-line i.hot")!.style.top)).toBeCloseTo(20_000 / 40_000 * 400);
    rail.dispatchEvent(new PointerEvent("pointerleave"));
    expect(rail.querySelector(".rail-line i.hot")).toBeNull();
  });

  it("after a redraw under the pointer, darkens the tick now nearest it", () => {
    const r = promptRail(thread, prompts);
    document.body.append(r.el);
    r.layout();
    pointer(r.el, "pointermove", 100);
    // Only the second half is shown now: its first tick, at 200 px, is nearest 100 px.
    r.update(prompts.slice(50));
    r.layout();
    const hot = r.el.querySelectorAll<HTMLElement>(".rail-line i.hot");
    expect(hot.length).toBe(1);
    expect(parseFloat(hot[0].style.top)).toBeCloseTo(20_000 / 40_000 * 400);
    expect(r.el.querySelector(".rail-card")!.textContent).toContain("prompt 50");
  });

  it("a redraw after the pointer leaves shows no card and no darkened tick", () => {
    const r = promptRail(thread, prompts);
    document.body.append(r.el);
    r.layout();
    pointer(r.el, "pointermove", 100);
    r.el.dispatchEvent(new PointerEvent("pointerleave"));
    r.layout();
    expect(r.el.querySelector<HTMLElement>(".rail-card")!.hidden).toBe(true);
    expect(r.el.querySelector(".rail-line i.hot")).toBeNull();
  });

  it.each(["scroll", "blur", "Escape", "click-away", "card-click", "pointerleave"])("dismisses a hover preview on %s", (event) => {
    const rail = mount();
    pointer(rail, "pointermove", 100);
    const card = rail.querySelector<HTMLElement>(".rail-card")!;
    expect(card.hidden).toBe(false);
    if (event === "scroll") thread.dispatchEvent(new Event("scroll"));
    if (event === "blur") window.dispatchEvent(new Event("blur"));
    if (event === "Escape") document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    if (event === "click-away") document.body.click();
    if (event === "card-click") card.click();
    if (event === "pointerleave") {
      pointer(rail, "pointerdown", 100);
      rail.dispatchEvent(new PointerEvent("pointerleave"));
    }
    expect(card.hidden).toBe(true);
    expect(rail.querySelector(".hot")).toBeNull();
  });

  it("keeps the scrub preview through its own scroll, then hides on release", () => {
    const rail=mount();
    pointer(rail,"pointerdown",0); pointer(rail,"pointermove",200);
    thread.dispatchEvent(new Event("scroll"));
    expect(rail.querySelector<HTMLElement>(".rail-card")!.hidden).toBe(false);
    pointer(rail,"pointerup",200);
    expect(rail.querySelector<HTMLElement>(".rail-card")!.hidden).toBe(true);
  });

  it("dismisses the hovered preview even after another rail claims the keyboard", () => {
    const rail=mount(); pointer(rail,"pointermove",100);
    const other=document.createElement("div");document.body.append(other);
    promptRail(other,[]);
    window.dispatchEvent(new Event("blur"));
    expect(rail.querySelector<HTMLElement>(".rail-card")!.hidden).toBe(true);
  });

  it("jumps to the prompt nearest a click", () => {
    const rail = mount();
    pointer(rail, "pointerdown", 105);
    pointer(rail, "pointerup", 105);
    // The dot at 104 px is prompts 26–27; the thumb lands on 26 at the reading place.
    expect(thread.scrollTop).toBe(26 * 400 / 40_000 * 39_600);
  });

  it("scrubs the thread as the pointer drags, with the card on the nearest prompt", () => {
    const rail = mount();
    pointer(rail, "pointerdown", 0);
    pointer(rail, "pointermove", 200);
    expect(thread.scrollTop).toBe(19_800);
    expect(rail.classList.contains("scrub")).toBe(true);
    const card = rail.querySelector<HTMLElement>(".rail-card")!;
    expect(card.hidden).toBe(false);
    expect(card.textContent).toContain("prompt 50");
    expect(card.textContent).toContain("Ada · 2 min ago");
    pointer(rail, "pointermove", 300);
    expect(thread.scrollTop).toBe(29_700);
    pointer(rail, "pointerup", 300);
    // A drag isn't also a click.
    expect(thread.scrollTop).toBe(29_700);
    expect(rail.classList.contains("scrub")).toBe(false);
  });

  it("a cancelled drag stops scrubbing", () => {
    const rail = mount();
    pointer(rail, "pointerdown", 0);
    pointer(rail, "pointermove", 200);
    pointer(rail, "pointercancel", 200);
    expect(rail.classList.contains("scrub")).toBe(false);
    pointer(rail, "pointermove", 300);
    expect(thread.scrollTop).toBe(19_800);
  });

  it("Option+Up and Option+Down step through the prompts", () => {
    mount();
    const key = (k: string, target: EventTarget = document.body) => target.dispatchEvent(new KeyboardEvent("keydown", { key: k, altKey: true, bubbles: true }));
    key("ArrowDown");
    expect(thread.scrollTop).toBe(396);
    expect(parseFloat(document.querySelector<HTMLElement>("i.reading")!.style.top)).toBe(4);
    key("ArrowDown");
    expect(thread.scrollTop).toBe(792);
    key("ArrowUp");
    expect(thread.scrollTop).toBe(396);
    key("ArrowUp");
    expect(thread.scrollTop).toBe(0);
    // Multi-line text in the composer keeps Option+arrow for the caret.
    const field = document.createElement("textarea");
    field.value = "one\ntwo";
    document.body.append(field);
    key("ArrowDown", field);
    expect(thread.scrollTop).toBe(0);
  });

  it("leaves Option+arrow to any field with text in it, rich text, a select, and an IME", () => {
    mount();
    const key = (target: EventTarget, isComposing = false) => target.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, isComposing }));
    const input = document.createElement("input");
    input.value = "one line";
    const rich = document.createElement("div");
    rich.contentEditable = "true";
    const select = document.createElement("select");
    document.body.append(input, rich, select);
    for (const t of [input, rich, select]) key(t);
    key(document.body, true);
    expect(thread.scrollTop).toBe(0);
    // An empty composer has no caret to move: the key steps.
    const empty = document.createElement("textarea");
    document.body.append(empty);
    key(empty);
    expect(thread.scrollTop).toBe(396);
  });

  it("treats the chat box as a field: Option+arrow steps when it is empty and moves its caret when it isn't", () => {
    mount();
    const key = (target: EventTarget) => target.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true }));
    const box = textBox({ label: "Message", className: "vc-text" });
    document.body.append(box);
    box.value = "one\ntwo";
    key(box);
    expect(thread.scrollTop).toBe(0);
    box.value = "";
    key(box);
    expect(thread.scrollTop).toBe(396);
  });

  it("scrolling moves the current mark without re-measuring the prompts or redrawing the dots", () => {
    const rail = mount();
    const first = rail.querySelector(".rail-line i");
    reads = 0;
    thread.scrollTop = 20_000;
    thread.dispatchEvent(new Event("scroll"));
    expect(reads).toBe(0);
    expect(rail.querySelector(".rail-line i")).toBe(first);
    expect(parseFloat(rail.querySelector<HTMLElement>(".rail-line i.cur")!.style.top)).toBeCloseTo(20_000 / 39_600 * 400);
    expect(rail.querySelectorAll(".rail-line i.cur").length).toBe(1);
  });

  it("keeps a scrub going when the thread is redrawn under it", () => {
    const r = promptRail(thread, prompts);
    document.body.append(r.el);
    r.layout();
    pointer(r.el, "pointerdown", 0);
    pointer(r.el, "pointermove", 200);
    // A render moves the rail into a new box, which can drop its pointer capture.
    r.update(prompts.slice());
    document.body.append(r.el);
    r.el.dispatchEvent(new PointerEvent("lostpointercapture"));
    pointer(r.el, "pointermove", 300);
    expect(thread.scrollTop).toBe(29_700);
    expect(r.el.classList.contains("scrub")).toBe(true);
  });

  describe("where the line ends", () => {
    const end = (r: { el: HTMLElement }) => r.el.querySelector<HTMLElement>(".rail-line:not(.rail-answers)")!.style.getPropertyValue("--rail-end");

    it("fades out by the top of the lowest prompt's mark", () => {
      const r = promptRail(thread, prompts);
      document.body.append(r.el);
      r.layout();
      const dots = placeDots(prompts.map((p) => p.el.offsetTop), 40_000, 400);
      // The current prompt's mark, the largest, is 8 px across.
      expect(end(r)).toBe(`${dots[dots.length - 1].y - 4}px`);
    });

    it("ends above a red answer mark drawn below every prompt", () => {
      const r = promptRail(thread, prompts.slice(0, 50));
      document.body.append(r.el);
      const msg = prompts[90].el;
      r.update(prompts.slice(0, 50), [{ el: msg, label: "Answer Ada's question", open: () => {} }]);
      r.layout();
      const tick = r.el.querySelector<HTMLElement>(".rail-answer")!;
      // The red mark's dot is 8 px across, centred on the tick's place.
      expect(parseFloat(end(r))).toBeCloseTo(parseFloat(tick.style.top) - 4);
    });

    it("runs the rail's whole height with no mark on it", () => {
      const r = promptRail(thread, []);
      document.body.append(r.el);
      r.layout();
      expect(end(r)).toBe("");
    });
  });

  describe("a red tick for a question waiting on an answer", () => {
    const setup = () => {
      const r = promptRail(thread, prompts);
      document.body.append(r.el);
      const msg = prompts[10].el;
      msg.dataset.msg = "ask-10";
      const opened: string[] = [];
      const answer = (tag: string) => ({ el: msg, label: "Answer Ada's question", open: () => opened.push(tag) });
      r.update(prompts, [answer("first")]);
      r.layout();
      const tick = () => r.el.querySelector<HTMLButtonElement>(".rail-answer")!;
      return { r, answer, opened, tick };
    };

    it("opens when a render moves the rail between press and release, on the newest question", () => {
      const { r, answer, opened, tick } = setup();
      const pressed = tick();
      pressed.dispatchEvent(new PointerEvent("pointerdown", { clientY: 40, bubbles: true }));
      // A render builds a new box for the thread and moves the rail into it; a browser drops the
      // native click of a press whose element left the page, so the release alone has to open it.
      r.update(prompts.slice(), [answer("second")]);
      r.el.remove();
      document.body.append(r.el);
      r.layout();
      expect(tick()).toBe(pressed);
      pressed.dispatchEvent(new PointerEvent("pointerup", { clientY: 40, bubbles: true }));
      expect(opened).toEqual(["second"]);
    });

    it("scrubs the thread when dragged from, and isn't opened by the drag", () => {
      const { r, opened, tick } = setup();
      tick().dispatchEvent(new PointerEvent("pointerdown", { clientY: 40, bubbles: true }));
      pointer(r.el, "pointermove", 200);
      expect(thread.scrollTop).toBe(19_800);
      expect(r.el.classList.contains("scrub")).toBe(true);
      pointer(r.el, "pointerup", 200);
      expect(thread.scrollTop).toBe(19_800);
      expect(r.el.classList.contains("scrub")).toBe(false);
      expect(opened).toEqual([]);
    });

    it("ends a press released off the rail, so a later hover doesn't scrub", () => {
      const { r, opened, tick } = setup();
      tick().dispatchEvent(new PointerEvent("pointerdown", { clientY: 40, bubbles: true }));
      document.body.dispatchEvent(new PointerEvent("pointerup", { clientY: 40, bubbles: true }));
      expect(r.el.classList.contains("scrub")).toBe(false);
      pointer(r.el, "pointermove", 200);
      expect(thread.scrollTop).toBe(0);
      expect(opened).toEqual([]);
    });

    it("isn't opened by a right-click or a Control-click", () => {
      const { opened, tick } = setup();
      const t = tick();
      for (const init of [{ button: 2 }, { button: 0, ctrlKey: true }]) {
        t.dispatchEvent(new PointerEvent("pointerdown", { clientY: 40, bubbles: true, ...init }));
        t.dispatchEvent(new PointerEvent("pointerup", { clientY: 40, bubbles: true, ...init }));
      }
      expect(opened).toEqual([]);
    });

    it("opens once on a press that stays put, without jumping the thread, and from the keyboard", () => {
      const { r, opened, tick } = setup();
      const t = tick();
      t.dispatchEvent(new PointerEvent("pointerdown", { clientY: 40, bubbles: true }));
      t.dispatchEvent(new PointerEvent("pointermove", { clientY: 41, bubbles: true }));
      expect(r.el.querySelector<HTMLElement>(".rail-card")!.hidden).toBe(true);
      t.dispatchEvent(new PointerEvent("pointerup", { clientY: 41, bubbles: true }));
      // The browser's own click after that release doesn't open it a second time.
      t.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
      expect(opened).toEqual(["first"]);
      expect(thread.scrollTop).toBe(0);
      // Enter or Space: a click with no pointer behind it.
      t.dispatchEvent(new MouseEvent("click", { detail: 0, bubbles: true }));
      expect(opened).toEqual(["first", "first"]);
    });
  });

  it("stepTarget finds nothing past either end", () => {
    const tops = [0, 400, 800];
    expect(stepTarget(tops, 0, 400, 1200, -1)).toBe(-1);
    expect(stepTarget(tops, 800, 400, 1200, 1)).toBe(-1);
  });
});

describe("the place a send left", () => {
  it("keeps one button for a mark through redraws, so its fade isn't restarted, and a new mark replaces it", () => {
    const thread = document.createElement("div");
    const msg = document.createElement("div");
    thread.append(msg);
    const r = promptRail(thread, []);
    let opened = 0;
    const at = Date.now() - 5_000;
    r.back({ el: msg, at, stay: 30_000, fade: 4_000, open: () => opened++ });
    r.layout();
    const dot = r.el.querySelector<HTMLButtonElement>(".rail-back")!;
    expect(dot.getAttribute("aria-label")).toBe("Back to where you were reading");
    expect(dot.style.animationDuration).toBe("4000ms");
    expect(parseInt(dot.style.animationDelay)).toBeGreaterThan(24_000);
    expect(parseInt(dot.style.animationDelay)).toBeLessThanOrEqual(25_000);
    r.back({ el: msg, at, stay: 30_000, fade: 4_000, open: () => opened++ });
    r.layout();
    expect(r.el.querySelector(".rail-back")).toBe(dot);
    dot.click();
    expect(opened).toBe(1);
    r.back({ el: msg, at: at + 1, stay: 30_000, fade: 4_000, open: () => {} });
    r.layout();
    expect(r.el.querySelectorAll(".rail-back")).toHaveLength(1);
    expect(r.el.querySelector(".rail-back")).not.toBe(dot);
    // Fading, it still goes back.
    r.back({ el: msg, at: Date.now() - 33_000, stay: 30_000, fade: 4_000, open: () => opened++ });
    r.layout();
    r.el.querySelector<HTMLButtonElement>(".rail-back")!.click();
    expect(opened).toBe(2);
    // Faded, its button no longer goes back, even before it is taken away.
    let late = 0;
    r.back({ el: msg, at: Date.now() - 34_001, stay: 30_000, fade: 4_000, open: () => late++ });
    r.layout();
    r.el.querySelector<HTMLButtonElement>(".rail-back")!.click();
    expect(late).toBe(0);
    r.back(null);
    expect(r.el.querySelector(".rail-back")).toBeNull();
  });
});

describe("a resized thread", () => {
  it("is measured for its marks once, on the next frame, never in the observer", () => {
    const resized: (() => void)[] = [], frames: FrameRequestCallback[] = [];
    vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { resized.push(cb); } observe() {} disconnect() {} });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    try {
      const thread = document.createElement("div"), msg = document.createElement("div");
      thread.append(msg);
      document.body.append(thread);
      let height = 1000, measured = 0;
      Object.defineProperty(msg, "offsetTop", { get: () => 500 });
      Object.defineProperty(thread, "clientHeight", { get: () => 400 });
      Object.defineProperty(thread, "scrollHeight", { get: () => { measured++; return height; } });
      const rail = promptRail(thread, [{ el: msg, text: "Pick an icon", at: 0, who: "You" }]);
      rail.layout();
      const top = () => rail.el.querySelector<HTMLElement>(".rail-line:not(.rail-answers) i")!.style.top;
      expect(parseFloat(top())).toBeCloseTo(500 / 1000 * 400);
      expect(resized).toHaveLength(1);
      height = 2000;
      measured = 0;
      resized[0]();
      resized[0]();
      expect(measured).toBe(0);
      expect(frames).toHaveLength(1);
      frames.shift()!(0);
      expect(parseFloat(top())).toBeCloseTo(500 / 2000 * 400);
      resized[0]();
      expect(frames).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("puts the mark of a message that isn't drawn at the end of the rail it is past, in one button through redraws", () => {
    const thread = document.createElement("div"), msg = document.createElement("div");
    msg.dataset.msg = "m";
    Object.defineProperty(msg, "offsetTop", { get: () => 500 });
    Object.defineProperty(thread, "clientHeight", { get: () => 400 });
    Object.defineProperty(thread, "scrollHeight", { get: () => 1000 });
    const rail = promptRail(thread, []);
    const show = (label: string) => {
      rail.update([], [{ el: "start", label, open: () => {} }, { el: msg, label: "here", open: () => {} }, { el: "end", label: "later", open: () => {} }]);
      rail.layout();
      return [...rail.el.querySelectorAll<HTMLElement>(".rail-answer")];
    };
    const marks = show("earlier");
    expect(marks[0].style.top).toBe("8px");
    expect(parseFloat(marks[1].style.top)).toBeCloseTo(500 / 1000 * 400);
    expect(marks[2].style.top).toBe("392px");
    const again = show("even earlier");
    expect(again.every((b, i) => b === marks[i])).toBe(true);
    expect(again[0].getAttribute("aria-label")).toBe("even earlier");
  });
});
