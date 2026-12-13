// @vitest-environment happy-dom
import capturesJson from "../assets/whats-new/v0.1.11/captures.json?raw";
import { RELEASE_FEATURES } from "./releaseCaptures";
import release011 from "../../docs/releases/v0.1.11.md?raw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WHATS_NEW_NOTES } from "../../dev/whatsNewFixture";
import { DEMO_MARK, notesParts } from "../whatsNewLogic";
import { closeDemo, releaseNotes } from "./releaseNotes";
import { DEMO_IDS, demo, sectionBanner } from "./whatsNewDemos";

vi.mock("../app", () => ({ call: vi.fn() }));

afterEach(() => { closeDemo(); document.body.replaceChildren(); });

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

  it("every demo builds, and v0.1.10's notes name only demos that exist", () => {
    for (const id of DEMO_IDS) expect(demo(id)?.getAttribute("aria-label")).toBeTruthy();
    const named = notesParts(WHATS_NEW_NOTES).flatMap((p) => [...p.body.matchAll(DEMO_MARK)].map((m) => m[1]));
    expect(named.length).toBe(13);
    for (const id of named) expect(DEMO_IDS).toContain(id);
    expect(shown(WHATS_NEW_NOTES).querySelectorAll(".demo-open").length).toBe(13);
  });
});

describe("pencil artwork", () => {
  it("keeps each live shared-canvas pointer named in the mobile design scene", () => {
    const art = demo("shared-canvas")!;
    expect([...art.querySelectorAll("svg text")].map(label => label.textContent)).toEqual(["Maya", "Jon"]);
    expect(art.getAttribute("aria-label")).toContain("live, each with their own pointer and name");
  });
  it("gives every section an inline deterministic banner, including new headings", () => {
    const keys = notesParts(WHATS_NEW_NOTES).map(p => p.section).filter(Boolean);
    const shownNotes = shown(WHATS_NEW_NOTES);
    const banners = [...shownNotes.querySelectorAll(".section-banner svg")];
    expect(banners).toHaveLength(keys.length);
    const themes = ["agents-and-chat", "tasks-and-the-board", "memory", "stop-everything", "1password", "shared-canvases", "more", "fixes"];
    expect(new Set(themes.map(key => sectionBanner(key)!.innerHTML)).size).toBe(themes.length);
    for (const key of ["agents-and-chat", "tasks-and-the-board", "memory", "stop-everything", "1password", "shared-canvases", "more", "fixes", "future-heading", "constructor", ""]) {
      const first = sectionBanner(key)!;
      expect(first).not.toBeNull();
      expect(first.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 560 80");
      expect(first.getAttribute("aria-hidden")).toBe("true");
      expect(first.innerHTML).toBe(sectionBanner(key)!.innerHTML);
      expect(first.querySelectorAll("svg > g").length).toBeGreaterThan(2);
    }
  });

  it.each(["agent-terminal", "task-canvases", "memory", "env-backup", "shared-canvas"])("draws %s with the same seeded graphite pencil", id => {
    const art = demo(id)!;
    expect(art.getAttribute("aria-label")).toBeTruthy();
    expect(art.querySelectorAll("svg > g").length).toBeGreaterThan(2);
    expect(art.querySelector('path[stroke="#3d3b36"]')).not.toBeNull();
    expect(art.innerHTML).toBe(demo(id)!.innerHTML);
    expect(art.querySelector("image, foreignObject, script")).toBeNull();
  });
});


describe("v0.1.11 feature captures", () => {
  const notes = release011.split("## What's new\n")[1];
  it("matches every product feature to its own real capture, leaving notices and fixes plain", () => {
    const host = document.createElement("div");
    host.append(...releaseNotes(notes, "0.1.11"));
    const images = [...host.querySelectorAll<HTMLImageElement>(".demo-capture img")];
    expect(images).toHaveLength(12);
    expect(new Set(images.map(i => i.src)).size).toBe(12);
    expect(images.map(i => i.parentElement?.dataset.feature)).toEqual([
      "task-epic-pills", "task-details", "keep-reading-place", "visual-whats-new",
      "epic-mini-board", "start-now", "task-detail-fields", "memory-live-updates",
      "memory-timeline", "sparkle-key-saved", "settings-navigation", "redacted-sharing",
    ]);
    for (const image of images) {
      expect(image.alt).toBeTruthy();
      expect(image.closest("li")?.querySelector("strong")?.textContent).toBeTruthy();
    }
    expect(host.querySelector('[data-section="fixes"] .demo-open')).toBeNull();
    expect(host.querySelector('[data-section="rooms-and-privacy"] li:first-child .demo-open')).toBeNull();
    expect(host.textContent).toContain("without leaving chat");
  });
  it("replaces unrelated legacy markers only in the known version", () => {
    const cached = "### Agents and chat\n- **Read a task without leaving chat:** click a task mention to expand its details in place.\n- **Visual What's new:** enlarge a feature. <!-- demo:agent-row -->";
    const host = document.createElement("div");
    host.append(...releaseNotes(cached, "0.1.11"));
    expect(host.querySelectorAll(".demo-capture")).toHaveLength(2);
    expect(host.textContent).toContain("without leaving chat");
    expect(host.querySelector(".demo-agent-row")).toBeNull();
    const future = document.createElement("div");
    future.append(...releaseNotes(cached, "9.0.0"));
    expect(future.querySelector(".demo-capture")).toBeNull();
    expect(future.querySelector(".demo-agent-row")).not.toBeNull();
  });
});


describe("authored feature walkthroughs", () => {
  afterEach(() => { closeDemo(); document.body.replaceChildren(); });
  function tour() {
    const scrim = document.createElement("div"); scrim.className = "whats-new-scrim";
    const notes = document.createElement("div"); notes.className = "whats-new";
    notes.append(...releaseNotes("### Agents and chat\n- **Task and epic pills:** task references.", "0.1.11"));
    scrim.append(notes);document.body.replaceChildren(scrim);
    const opener = notes.querySelector<HTMLButtonElement>(".demo-open")!;opener.click();
    return {scrim, notes, opener, zoom:scrim.querySelector<HTMLElement>(".demo-zoom")!};
  }
  it("shows one pointed note with X and bounded Back/Next, and resets on reopening", () => {
    const {scrim, notes, opener, zoom} = tour();
    const note = zoom.querySelector(".demo-step-note")!;
    const first = note.textContent;
    const target = zoom.querySelector<HTMLElement>(".demo-target")!;
    const firstPoint = target.style.cssText;
    const back = zoom.querySelector<HTMLButtonElement>('[aria-label="Back, previous step"]')!;
    const next = zoom.querySelector<HTMLButtonElement>('[aria-label="Next, next step"]')!;
    expect(back.disabled).toBe(true); expect(next.disabled).toBe(false);
    expect(zoom.querySelectorAll(".demo-tour-card")).toHaveLength(1);
    expect(notes.hasAttribute("inert")).toBe(true);
    next.click();expect(note.textContent).not.toBe(first);expect(target.style.cssText).not.toBe(firstPoint);
    expect(next.disabled).toBe(true);expect(back.disabled).toBe(false);
    back.click();expect(note.textContent).toBe(first);expect(back.disabled).toBe(true);
    zoom.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click();
    expect(notes.hasAttribute("inert")).toBe(false);expect(notes.hasAttribute("aria-hidden")).toBe(false);
    expect(document.activeElement).toBe(opener);
    opener.click();expect(scrim.querySelector(".demo-step-count")?.textContent).toBe("1 of 2");
  });
  it("traps Tab in the enlarged view and Escape closes only that view", () => {
    const {scrim,notes,zoom,opener} = tour();
    const close = zoom.querySelector<HTMLButtonElement>('[aria-label="Close"]')!;
    const next = zoom.querySelector<HTMLButtonElement>('[aria-label="Next, next step"]')!;
    next.focus();next.dispatchEvent(new KeyboardEvent("keydown",{key:"Tab",bubbles:true,cancelable:true}));
    expect(document.activeElement).toBe(close);
    close.dispatchEvent(new KeyboardEvent("keydown",{key:"Tab",shiftKey:true,bubbles:true,cancelable:true}));
    expect(document.activeElement).toBe(next);
    next.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}));
    expect(scrim.querySelector(".demo-zoom")).toBeNull();expect(notes.isConnected).toBe(true);expect(document.activeElement).toBe(opener);
  });
});

it("bundles captures from committed source with matching accessible descriptions", () => {
  const provenance = JSON.parse(capturesJson) as {source: string; dirty: boolean; images: {file:string;alt:string}[]};
  expect(provenance.source).toMatch(/^[a-f0-9]{40}$/);
  expect(provenance.dirty).toBe(false);
  expect(provenance.images.map(image => [image.file, image.alt]).sort(([a], [b]) => a.localeCompare(b))).toEqual(RELEASE_FEATURES.map(feature => [feature.id + ".png", feature.alt]).sort(([a], [b]) => a.localeCompare(b)));
  const scrim = document.createElement("div");
  scrim.className = "whats-new-scrim";
  scrim.append(...releaseNotes("### Agents and chat\n- **Task and epic pills:** task references.", "0.1.11"));
  document.body.replaceChildren(scrim);
  const button = scrim.querySelector<HTMLButtonElement>(".demo-open")!;
  expect(button.getAttribute("aria-label")).toBe("Show how it works: Task and epic pills");
  button.click();
  expect(scrim.querySelector(".demo-zoom")?.getAttribute("aria-label")).toBe(RELEASE_FEATURES.find(feature => feature.id === "task-epic-pills")!.alt);
  closeDemo();
  document.body.replaceChildren();
});


it("authors bounded targets and notes for every feature", () => {
  for (const feature of RELEASE_FEATURES) {
    expect(feature.steps.length).toBeGreaterThan(0);
    for (const step of feature.steps) {
      expect(step.text.trim().length).toBeGreaterThan(0);
      expect(step.target.x).toBeGreaterThanOrEqual(0);expect(step.target.x).toBeLessThanOrEqual(100);
      expect(step.target.y).toBeGreaterThanOrEqual(0);expect(step.target.y).toBeLessThanOrEqual(100);
    }
  }
});

it("recaptures keyboard focus from the page body and works without ResizeObserver", () => {
  vi.stubGlobal("ResizeObserver", undefined);
  try {
    const scrim = shown("### Agents and chat\n- **Task and epic pills:** task references.");
    scrim.replaceChildren(...releaseNotes("### Agents and chat\n- **Task and epic pills:** task references.", "0.1.11"));
    scrim.querySelector<HTMLButtonElement>(".demo-open")!.click();
    const close = scrim.querySelector<HTMLButtonElement>('.demo-zoom [aria-label="Close"]')!;
    close.blur();
    expect(document.activeElement).toBe(document.body);
    document.body.dispatchEvent(new KeyboardEvent("keydown", {key:"Tab",bubbles:true,cancelable:true}));
    expect(document.activeElement).toBe(close);
    close.blur();
    document.body.dispatchEvent(new KeyboardEvent("keydown", {key:"Tab",shiftKey:true,bubbles:true,cancelable:true}));
    expect(document.activeElement).toBe(scrim.querySelector('.demo-zoom [aria-label="Next, next step"]'));
    (document.activeElement as HTMLElement).blur();
    document.body.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape",bubbles:true,cancelable:true}));
    expect(scrim.querySelector(".demo-zoom")).toBeNull();
  } finally {vi.unstubAllGlobals();}
});
