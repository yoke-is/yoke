// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { WHATS_NEW_NOTES } from "../../dev/whatsNewFixture";
import { DEMO_MARK, notesParts } from "../whatsNewLogic";
import { BUNDLED_CAPTURES, type Captures } from "./releaseCaptures";
import { cardGoesBelow } from "./demoTour";
import { closeDemo, releaseNotes } from "./releaseNotes";
import { DEMO_IDS, demo, sectionBanner } from "./whatsNewDemos";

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

  it("puts each ### section in its own block, with a slot for its banner", () => {
    const el = shown();
    const sections = [...el.querySelectorAll<HTMLElement>(".notes-section")];
    expect(sections.map((s) => [s.dataset.section, s.querySelector("h3")?.textContent])).toEqual([
      ["agents-and-chat", "Agents and chat"],
      ["fixes", "Fixes"],
    ]);
    for (const s of sections) expect(s.firstElementChild?.className).toBe("section-banner");
    expect(el.textContent).not.toContain("<!--");
    expect(el.textContent).toContain("Intro.");
  });

  it("gives a thumbnail to the bullets with a demo this version has, and none to the others", () => {
    const el = shown();
    const items = [...el.querySelectorAll(".notes-section > ul > li")];
    expect(items.map((li) => li.querySelector(".demo-open")?.getAttribute("aria-label") ?? null)).toEqual([
      "Show how it works: One line per agent",
      null,
      null,
      null,
    ]);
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

  it("a bullet with two demo comments gets one thumbnail, its last", () => {
    const el = shown("### S\n- **A** <!-- demo:agent-row --> and **B** <!-- demo:rename -->");
    expect(el.querySelectorAll(".demo-open").length).toBe(1);
    expect(el.querySelector(".demo-frame .demo-rename")).not.toBeNull();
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

  it("every demo builds, and v0.1.10's notes name only demos that exist, but Memory's", () => {
    for (const id of DEMO_IDS) expect(demo(id)?.getAttribute("aria-label")).toBeTruthy();
    const named = notesParts(WHATS_NEW_NOTES).flatMap((p) => [...p.body.matchAll(DEMO_MARK)].map((m) => m[1]));
    expect(named.length).toBe(13);
    // Memory's section banner is its picture; published notes still mark it, and it shows no thumbnail.
    expect(DEMO_IDS).not.toContain("memory");
    for (const id of named.filter((id) => id !== "memory")) expect(DEMO_IDS).toContain(id);
    expect(shown(WHATS_NEW_NOTES).querySelectorAll(".demo-open").length).toBe(12);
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
      const scene = li.querySelector(".demo-frame > *");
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

  it("names the enlarged view and the thumbnail's button after the capture's bullet", () => {
    const el = document.createElement("div");
    el.className = "whats-new-scrim";
    el.append(...releaseNotes(notes, "0.2.0", captures));
    document.body.replaceChildren(el);
    const open = el.querySelectorAll<HTMLButtonElement>(".demo-open")[1];
    expect(open.getAttribute("aria-label")).toBe("Show how it works: Task pills");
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
});

describe("pencil artwork", () => {
  it("keeps each live shared-canvas pointer named in the mobile design scene", () => {
    const art = demo("shared-canvas")!;
    expect([...art.querySelectorAll("svg text")].map(label => label.textContent)).toEqual(["Maya", "Jon"]);
    expect(art.getAttribute("aria-label")).toContain("live, each with their own pointer and name");
  });
  it("gives known historical sections deterministic art without repeating a fallback for unknown headings", () => {
    const keys = notesParts(WHATS_NEW_NOTES).map(p => p.section).filter(Boolean);
    const shownNotes = shown(WHATS_NEW_NOTES);
    const banners = [...shownNotes.querySelectorAll(".section-banner > *")];
    expect(banners).toHaveLength(keys.length);
    const themes = ["agents-and-chat", "tasks-and-the-board", "memory", "stop-everything", "1password", "shared-canvases", "more", "fixes"];
    expect(new Set(themes.map(key => sectionBanner(key)!.innerHTML)).size).toBe(themes.length);
    for (const key of ["agents-and-chat", "tasks-and-the-board", "stop-everything", "1password", "shared-canvases", "more", "fixes"]) {
      const first = sectionBanner(key)!;
      expect(first).not.toBeNull();
      expect(first.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 560 80");
      expect(first.getAttribute("aria-hidden")).toBe("true");
      expect(first.innerHTML).toBe(sectionBanner(key)!.innerHTML);
      expect(first.querySelectorAll("svg > g").length).toBeGreaterThan(2);
    }
    for (const key of ["future-heading", "constructor", ""]) expect(sectionBanner(key)).toBeNull();
  });

  it.each(["agent-terminal", "task-canvases", "env-backup", "shared-canvas"])("draws %s with the same seeded graphite pencil", id => {
    const art = demo(id)!;
    expect(art.getAttribute("aria-label")).toBeTruthy();
    expect(art.querySelectorAll("svg > g").length).toBeGreaterThan(2);
    expect(art.querySelector('path[stroke="#3d3b36"]')).not.toBeNull();
    expect(art.innerHTML).toBe(demo(id)!.innerHTML);
    expect(art.querySelector("image, foreignObject, script")).toBeNull();
  });
});
