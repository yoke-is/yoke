// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { call } from "../app";
import { WHATS_NEW_NOTES } from "../../dev/whatsNewFixture";
import { DEMO_MARK, notesParts } from "../whatsNewLogic";
import { BUNDLED_CAPTURES, type Captures } from "./releaseCaptures";
import { STEP_MS, cardGoesBelow } from "./demoTour";
import { closeDemo, releaseNotes } from "./releaseNotes";
import { DEMO_IDS, demo } from "./whatsNewDemos";

vi.mock("../app", () => ({ call: vi.fn() }));

const NOTES = [
  "Intro.",
  "### Agents and chat",
  "- **One line per agent:** a row. <!-- demo:agent-row -->",
  "- **Tabs** say their names.",
  "- **Newer:** a demo this version doesn't have. <!-- demo:from-the-future -->",
  "### Fixes",
  "- A fix.",
].join("\n");

function shown(notes = NOTES) {
  const scrim = document.createElement("div");
  scrim.className = "whats-new-scrim";
  scrim.append(...releaseNotes(notes));
  document.body.replaceChildren(scrim);
  return scrim;
}

describe("What's new with demos", () => {
  afterEach(() => {
    closeDemo();
    document.body.replaceChildren();
  });

  it("puts each ### section in its own block under its heading, with no picture of its own", () => {
    const el = shown();
    const sections = [...el.querySelectorAll<HTMLElement>(".notes-section")];
    expect(sections.map((s) => s.firstElementChild?.outerHTML)).toEqual(["<h3>Agents and chat</h3>", "<h3>Fixes</h3>"]);
    expect(el.querySelectorAll("img, .notes-section > :not(h3, ul)").length).toBe(0);
    expect(el.textContent).not.toContain("<!--");
    expect(el.textContent).toContain("Intro.");
  });

  it("puts the demo above the words of each bullet that has one in this version, and none on the others", () => {
    const el = shown();
    const items = [...el.querySelectorAll(".notes-section > ul > li")];
    expect(items.map((li) => li.querySelector(".demo-open")?.getAttribute("aria-label") ?? null)).toEqual([
      "Enlarge: One line per agent",
      null,
      null,
      null,
    ]);
    expect([...items[0].children].map((c) => c.className)).toEqual(["demo-shot", "demo-words"]);
    expect(items[0].querySelector(".demo-words")?.textContent).toBe("One line per agent: a row.");
    expect(items[2].textContent).toBe("Newer: a demo this version doesn't have.");
  });

  it("a click enlarges the demo with the bullet's words, and closing it gives focus back", () => {
    const el = shown();
    const open = el.querySelector<HTMLElement>(".demo-open")!;
    open.click();
    const zoom = el.querySelector(".demo-zoom")!;
    expect(zoom.querySelector(".demo-stage .demo-agent-row")).not.toBeNull();
    expect(zoom.querySelector("figcaption")?.textContent).toBe("One line per agent: a row.");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");
    expect(closeDemo()).toBe(true);
    expect(el.querySelector(".demo-zoom")).toBeNull();
    expect(document.activeElement).toBe(open);
    expect(closeDemo()).toBe(false);
  });

  it("keeps a pull request's number and link as written, never a pill", () => {
    const url = "https://github.com/yoke-is/yoke/pull/12";
    const el = shown(`### Inbox\n- **Open PR #12** or yoke#952, PRs like #7, and [PR #12](${url}).\n\nSee ${url}`);
    expect(el.querySelector(".pr-pill")).toBeNull();
    expect(el.querySelector("li")?.textContent).toBe("Open PR #12 or yoke#952, PRs like #7, and PR #12.");
    expect([...el.querySelectorAll<HTMLElement>("a")].map((a) => [a.textContent, a.dataset.href])).toEqual([["PR #12", url], [url, url]]);
    expect(call).not.toHaveBeenCalled();
  });

  it("keeps a pull request's number and link as written in struck-through words too", () => {
    const url = "https://github.com/yoke-is/yoke/pull/12";
    const el = shown(`### Inbox\n- ~~Open PR #12 and [PR #7](${url})~~ is gone`);
    expect(el.querySelector(".pr-pill")).toBeNull();
    expect(el.querySelector("del")?.textContent).toBe("Open PR #12 and PR #7");
  });

  it("draws a pull request's long address short, still without a pill", () => {
    const url = "https://github.com/yoke-is/yoke-website/pull/1234";
    const el = shown(`### Inbox\n- Fixed in ${url}`);
    expect(el.querySelector(".pr-pill")).toBeNull();
    const a = el.querySelector<HTMLElement>("a")!;
    expect([a.textContent, a.dataset.href]).toEqual([url, url]);
    a.querySelectorAll(".link-unseen").forEach((part) => part.remove());
    expect(a.textContent).toBe("github.com/yoke-is/yoke-website/pull/");
  });

  it("a click outside the enlarged demo closes it", () => {
    const el = shown();
    el.querySelector<HTMLElement>(".demo-open")!.click();
    el.querySelector<HTMLElement>(".demo-zoom")!.click();
    expect(el.querySelector(".demo-zoom")).not.toBeNull();
    el.querySelector<HTMLElement>(".demo-zoom-scrim")!.click();
    expect(el.querySelector(".demo-zoom")).toBeNull();
  });

  it("a demo goes with the bullet its comment ends, whatever comes before it", () => {
    const el = shown("### S\n- - -\n```\n- not a bullet\n```\n1986. A year.\n- **Rows:** one line. <!-- demo:agent-row -->");
    const withDemo = el.querySelector(".has-demo");
    expect(withDemo?.querySelector(".demo-words")?.textContent).toBe("Rows: one line.");
    expect(el.querySelectorAll(".demo-open").length).toBe(1);
    expect(el.textContent).not.toMatch(/[\uE000\uE001]/);
  });

  it("a bullet with two demo comments gets one demo, its last", () => {
    const el = shown("### S\n- **A** <!-- demo:agent-row --> and **B** <!-- demo:rename -->");
    expect(el.querySelectorAll(".demo-open").length).toBe(1);
    expect(el.querySelector(".demo-shot .demo-rename")).not.toBeNull();
    expect(el.querySelector(".demo-words")?.textContent).toBe("A and B");
  });

  it("an id that only an Object has (constructor) is no demo", () => {
    expect(demo("constructor")).toBeNull();
    expect(demo("to-string")).toBeNull();
  });

  it("a demo left behind by a dialog that went away doesn't take the next Escape", () => {
    const el = shown();
    el.querySelector<HTMLElement>(".demo-open")!.click();
    el.remove();
    expect(closeDemo()).toBe(false);
  });

  it("every demo builds, and v0.1.10's notes show each one, and nothing where only a drawing stood", () => {
    for (const id of DEMO_IDS) expect(demo(id)?.getAttribute("aria-label")).toBeTruthy();
    const named = notesParts(WHATS_NEW_NOTES).flatMap((p) => [...p.body.matchAll(DEMO_MARK)].map((m) => m[1]));
    expect(named.length).toBe(13);
    expect(named.filter((id) => !DEMO_IDS.includes(id))).toEqual(["agent-terminal", "task-canvases", "memory", "env-backup", "shared-canvas"]);
    expect(shown(WHATS_NEW_NOTES).querySelectorAll(".demo-open").length).toBe(8);
  });
});

describe("real release captures", () => {
  const captures: Captures = {
    version: "0.2.0",
    images: [
      { id: "agent-row", src: "/agent-row.png", alt: "Agents, one row each" },
      { id: "task-pills", src: "/task-pills.png", alt: "Task pills in chat" },
    ],
  };
  const notes = [
    "### Chat",
    "- **One line per agent:** a row. <!-- demo:agent-row -->",
    "- **Task pills:** in chat. <!-- demo:task-pills -->",
    "- **No picture yet.**",
  ].join("\n");
  const scenes = (version?: string) => {
    const el = document.createElement("div");
    el.append(...releaseNotes(notes, version, captures));
    return [...el.querySelectorAll(".notes-section > ul > li")].map((li) => {
      const scene = li.querySelector(".demo-stage > *");
      return scene ? (scene.querySelector(":scope > img")?.getAttribute("src") ?? "animated") : null;
    });
  };

  it("a bullet shows its own capture in the release it was taken for, with or without a leading v", () => {
    expect(scenes("0.2.0")).toEqual(["/agent-row.png", "/task-pills.png", null]);
    expect(scenes("v0.2.0")).toEqual(["/agent-row.png", "/task-pills.png", null]);
  });

  it("in any other release the bullet keeps its animated demo, or none", () => {
    expect(scenes("0.2.1")).toEqual(["animated", null, null]);
    expect(scenes(undefined)).toEqual(["animated", null, null]);
  });

  it("names the enlarged view and the button that opens it after the capture's bullet", () => {
    const el = document.createElement("div");
    el.className = "whats-new-scrim";
    el.append(...releaseNotes(notes, "0.2.0", captures));
    document.body.replaceChildren(el);
    const open = el.querySelectorAll<HTMLButtonElement>(".demo-open")[1];
    expect(open.getAttribute("aria-label")).toBe("Enlarge: Task pills");
    open.click();
    expect(document.querySelector(".demo-zoom")?.getAttribute("aria-label")).toBe("Task pills in chat");
    expect(document.querySelector(".demo-zoom img")?.getAttribute("alt")).toBe("Task pills in chat");
    closeDemo();
    document.body.replaceChildren();
  });

  // Only the release being cut bundles images: its notes must give every feature bullet one.
  const releases = import.meta.glob<string>("../../docs/releases/*.md", { query: "?raw", eager: true, import: "default" });
  const bundled = BUNDLED_CAPTURES.version;
  it.skipIf(!bundled)("the bundled release's notes give every feature bullet its own capture", () => {
    const text = releases[`../../docs/releases/v${bundled}.md`];
    expect(text, `docs/releases/v${bundled}.md`).toBeTruthy();
    const whatsNew = text.split("## What's new")[1] ?? "";
    const missing = notesParts(whatsNew)
      .filter((p) => p.section !== null && !/^fixes$/i.test(p.section.trim()))
      .flatMap((p) => p.body.split("\n").filter((l) => /^\s*- /.test(l)))
      .filter((line) => {
        const id = [...line.matchAll(DEMO_MARK)].pop()?.[1];
        return !id || !BUNDLED_CAPTURES.images.some((i) => i.id === id);
      });
    expect(missing).toEqual([]);
    const ids = BUNDLED_CAPTURES.images.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    const within = (n: number) => n >= 0 && n <= 100;
    const steps = BUNDLED_CAPTURES.images.flatMap((i) => i.steps ?? []);
    expect(steps.filter((s) => !s.text.trim() || !within(s.x) || !within(s.y))).toEqual([]);
  });
});

describe("a capture's step cards", () => {
  const steps = [
    { text: "Press Listen.", x: 20, y: 30 },
    { text: "The word is highlighted.", x: 60, y: 70 },
    { text: "Stop ends it.", x: 80, y: 10 },
  ];
  const captures: Captures = { version: "0.2.0", images: [{ id: "listen", src: "/listen.png", alt: "Listen", steps }, { id: "plain", src: "/plain.png", alt: "Plain" }] };
  const notes = "### Chat\n- **Listen:** hear it. <!-- demo:listen -->\n- **Plain:** no notes. <!-- demo:plain -->";

  function opened(which = 0) {
    const scrim = document.createElement("div");
    scrim.className = "whats-new-scrim";
    const dialog = document.createElement("div");
    dialog.className = "whats-new";
    dialog.setAttribute("aria-modal", "true");
    dialog.append(...releaseNotes(notes, "0.2.0", captures));
    scrim.append(dialog);
    document.body.replaceChildren(scrim);
    const open = dialog.querySelectorAll<HTMLButtonElement>(".demo-open")[which];
    open.click();
    const zoom = scrim.querySelector<HTMLElement>(".demo-zoom")!;
    const button = (name: string) => zoom.querySelector<HTMLButtonElement>(`button[aria-label^="${name}"]`)!;
    const shows = () => [zoom.querySelector(".demo-step-note")?.textContent, zoom.querySelector(".demo-step-count")?.textContent, zoom.querySelector<HTMLElement>(".demo-target")?.style.left];
    return { scrim, dialog, open, zoom, button, shows };
  }
  const press = (key: string, init: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    (document.activeElement ?? document.body).dispatchEvent(e);
    return e;
  };
  afterEach(() => {
    closeDemo();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it("shows one note at a time, pointing at its part, and Back and Next stop at the ends", () => {
    const { button, shows } = opened();
    expect(shows()).toEqual(["Press Listen.", "1 of 3", "20%"]);
    expect([button("Back").disabled, button("Next").disabled]).toEqual([true, false]);
    button("Next").click();
    expect(shows()).toEqual(["The word is highlighted.", "2 of 3", "60%"]);
    expect([button("Back").disabled, button("Next").disabled]).toEqual([false, false]);
    button("Next").click();
    expect(shows()).toEqual(["Stop ends it.", "3 of 3", "80%"]);
    expect([button("Back").disabled, button("Next").disabled]).toEqual([false, true]);
    button("Back").click();
    expect(shows()).toEqual(["The word is highlighted.", "2 of 3", "60%"]);
  });

  it("keeps the keyboard's place when Back or Next reaches its end", () => {
    const { button } = opened();
    button("Next").focus();
    button("Next").click();
    expect(document.activeElement).toBe(button("Next"));
    button("Next").click();
    expect(document.activeElement).toBe(button("Back"));
    button("Back").click();
    button("Back").click();
    expect(document.activeElement).toBe(button("Next"));
  });

  it("the card's X closes the demo, gives focus back, and the next opening starts over", () => {
    const { scrim, open, zoom, button } = opened();
    expect(zoom.querySelectorAll('[aria-label="Close"]').length).toBe(1);
    expect(document.activeElement).toBe(button("Close"));
    button("Next").click();
    button("Close").click();
    expect(scrim.querySelector(".demo-zoom")).toBeNull();
    expect(document.activeElement).toBe(open);
    open.click();
    expect(scrim.querySelector(".demo-step-count")?.textContent).toBe("1 of 3");
  });

  it("Tab goes round the demo's controls, also from the page's body, until it closes", () => {
    const { dialog, button } = opened();
    expect(dialog.hasAttribute("inert")).toBe(true);
    press("Tab");
    expect(document.activeElement).toBe(button("Next"));
    press("Tab");
    expect(document.activeElement).toBe(button("Close"));
    press("Tab", { shiftKey: true });
    expect(document.activeElement).toBe(button("Next"));
    (document.activeElement as HTMLElement).blur();
    press("Tab", { shiftKey: true });
    expect(document.activeElement).toBe(button("Next"));
    (document.activeElement as HTMLElement).blur();
    press("Tab");
    expect(document.activeElement).toBe(button("Close"));
    closeDemo();
    expect(dialog.hasAttribute("inert")).toBe(false);
    expect(press("Tab").defaultPrevented).toBe(false);
  });

  it("leaves Tab to a dialog opened above it", () => {
    opened();
    const above = document.createElement("div");
    above.setAttribute("aria-modal", "true");
    document.body.append(above);
    expect(press("Tab").defaultPrevented).toBe(false);
  });

  it("a capture with no notes opens as a plain picture with its own X", () => {
    const { zoom, button } = opened(1);
    expect(zoom.querySelector(".demo-step-card")).toBeNull();
    expect(zoom.querySelector("img")?.getAttribute("src")).toBe("/plain.png");
    expect(document.activeElement).toBe(button("Close"));
  });

  it("puts the card under the picture when it would reach the ring, or the picture is narrow", () => {
    const wide = { width: 480, height: 270 };
    // Pointing at the middle leaves 135px on either side; the ring and the gaps take 29 of them.
    expect([106, 107].map((card) => cardGoesBelow(wide, card, 50))).toEqual([false, true]);
    expect([10, 90].map((y) => cardGoesBelow(wide, 200, y))).toEqual([false, false]);
    expect(cardGoesBelow({ width: 340, height: 191 }, 40, 10)).toBe(true);
  });

  it("works where the browser has no ResizeObserver", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    expect(opened().shows()[0]).toBe("Press Listen.");
  });

  describe("in the notes, before anything is enlarged", () => {
    /** Brings that much of the watched picture into view. */
    let scrollTo: (inView?: number) => void;
    let watched: Element | undefined;
    const inline = () => {
      const li = document.querySelector<HTMLElement>(".has-demo")!;
      return {
        li,
        at: () => li.querySelector(".demo-step-count")?.textContent,
        button: (name: string) => li.querySelector<HTMLButtonElement>(`button[aria-label^="${name}"]`)!,
      };
    };
    const show = () => {
      const scrim = document.createElement("div");
      scrim.className = "whats-new-scrim";
      scrim.append(...releaseNotes(notes, "0.2.0", captures));
      document.body.replaceChildren(scrim);
      return inline();
    };
    beforeEach(() => {
      vi.useFakeTimers();
      watched = undefined;
      vi.stubGlobal("IntersectionObserver", class {
        constructor(private seen: (e: { isIntersecting: boolean; intersectionRatio: number }[]) => void) {
          scrollTo = (intersectionRatio = 1) => { if (watched) this.seen([{ isIntersecting: intersectionRatio > 0, intersectionRatio }]); };
        }
        observe(el: Element) { watched = el; }
        disconnect() { watched = undefined; }
      });
    });
    afterEach(() => vi.useRealTimers());
    /** The note shown after each of the next `n` waits. */
    const after = (at: () => string | null | undefined, n: number) => Array.from({ length: n }, () => { vi.advanceTimersByTime(STEP_MS); return at(); });

    it("goes through its notes once when it scrolls into view, ends on the first, and never again", () => {
      const { at } = show();
      expect(after(at, 3)).toEqual(["1 of 3", "1 of 3", "1 of 3"]);
      expect(watched?.className).toBe("demo-picture");
      scrollTo(0);
      expect(after(at, 1)).toEqual(["1 of 3"]);
      scrollTo(0.2);
      expect(after(at, 2), "a sliver of it isn't in view").toEqual(["1 of 3", "1 of 3"]);
      scrollTo();
      expect(after(at, 6)).toEqual(["2 of 3", "3 of 3", "1 of 3", "1 of 3", "1 of 3", "1 of 3"]);
      scrollTo();
      expect(after(at, 2)).toEqual(["1 of 3", "1 of 3"]);
    });

    it("stops where the person takes over, with Next, Back or the keyboard", () => {
      const next = show();
      scrollTo();
      after(next.at, 1);
      next.button("Next").click();
      expect(after(next.at, 3)).toEqual(["3 of 3", "3 of 3", "3 of 3"]);

      const back = show();
      scrollTo();
      after(back.at, 1);
      back.button("Back").click();
      expect(after(back.at, 3)).toEqual(["1 of 3", "1 of 3", "1 of 3"]);

      const focus = show();
      scrollTo();
      after(focus.at, 1);
      focus.button("Next").focus();
      expect(after(focus.at, 3)).toEqual(["2 of 3", "2 of 3", "2 of 3"]);
    });

    it("doesn't start by itself once the person has used it", () => {
      const { at, button } = show();
      button("Next").click();
      scrollTo();
      expect(after(at, 2)).toEqual(["2 of 3", "2 of 3"]);
    });

    it("enlarging it stops it and opens on the same note", () => {
      const { at, button } = show();
      scrollTo();
      after(at, 1);
      button("Enlarge").click();
      const big = () => document.querySelector(".demo-zoom .demo-step-count")?.textContent;
      expect(big()).toBe("2 of 3");
      expect(after(big, 2)).toEqual(["2 of 3", "2 of 3"]);
      expect(at()).toBe("2 of 3");
    });

    it("stays still when the person asked for less motion", () => {
      vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === "(prefers-reduced-motion: reduce)" }));
      const { at, button } = show();
      expect(watched).toBeUndefined();
      expect(after(at, 2)).toEqual(["1 of 3", "1 of 3"]);
      button("Next").click();
      expect(at()).toBe("2 of 3");
    });

    it("waits while the window is hidden, and ends when What's new closes", () => {
      const { at, li } = show();
      scrollTo();
      const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      expect(after(at, 2)).toEqual(["1 of 3", "1 of 3"]);
      hidden.mockRestore();
      expect(after(at, 1)).toEqual(["2 of 3"]);
      li.remove();
      vi.advanceTimersByTime(STEP_MS);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("reads a note out only when the person moved to it", () => {
      const { li, button } = show();
      const live = () => li.querySelector(".demo-step-note")?.getAttribute("aria-live");
      scrollTo();
      expect(live()).toBe("off");
      button("Next").click();
      expect(live()).toBe("polite");
    });

    it("has no X on its card, since there is nothing to close", () => {
      expect(show().button("Close")).toBeNull();
    });
  });
});
