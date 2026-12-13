// What's new's demos: one small looping scene per feature, drawn with the app's own markup and
// CSS, so a demo looks like the window it shows. Where a feature has nothing to show in the
// window (it works in the background), a line sketch stands in. Release notes name a demo
// with `<!-- demo:ID -->` at the end of a bullet (see whatsNewLogic.ts); an id this version
// doesn't know shows no thumbnail.

import "./whatsNewDemos.css";
import { pillDot } from "../boardLogic";
import { KINDS, type KindKey } from "../agentLogic";
import { h } from "../dom";
import { kindIcon } from "./kindIcon";

/** A cursor that moves and clicks along the scene's own keyframes. */
function pointer(): HTMLElement {
  const p = h("span", { class: "demo-pointer", "aria-hidden": "true" });
  // A fixed arrow, drawn here.
  p.innerHTML = `<svg viewBox="0 0 16 20"><path d="M1 1 L1 16 L5 12.5 L8 19 L10.5 18 L7.6 11.6 L13 11.6 Z" fill="#fff" stroke="#15140f" stroke-width="1.3" stroke-linejoin="round"/></svg>`;
  return p;
}

const kind = (k: KindKey) => kindIcon({ key: k, ...KINDS[k] });

function row(k: KindKey, mark: string, name: Node | string, now: Node | string, busy = true): HTMLElement {
  return h(
    "li",
    { class: `agent ${busy ? "busy" : "idle"} mark-${mark}` },
    h("span", { class: "mark" }, kind(k)),
    h("span", { class: "who" }, typeof name === "string" ? h("span", { class: "name" }, name) : name),
    h("span", { class: "peek" }, h("span", { class: "now" }, now)),
  );
}

function scene(id: string, label: string, ...kids: (Node | null)[]): HTMLElement {
  return h("div", { class: `demo-scene demo-${id}`, role: "img", "aria-label": label }, ...kids);
}

const SCENES: Record<string, () => HTMLElement> = {
  "agent-row": () =>
    scene(
      "agent-row",
      "Agent rows, each showing one line: what its agent is doing now",
      h(
        "ul",
        { class: "agents" },
        row("claude", "green", "eng1", h("span", {}, h("span", { class: "demo-spin" }), " Booping… (36m ", h("span", { class: "demo-tick" }), "s)")),
        row("codex", "amber", "eng2", "Waiting on you: Do you want to proceed?"),
        row("gemini", "gray", "eng3", "yoke-7k2.6 · idle", false),
      ),
    ),

  rename: () =>
    scene(
      "rename",
      "Clicking an agent's name opens a box to rename it",
      h(
        "ul",
        { class: "agents" },
        row(
          "claude",
          "green",
          h(
            "span",
            { class: "demo-names" },
            h("span", { class: "name demo-old" }, "eng1"),
            h("span", { class: "agent-rename demo-box" }, h("input", { readonly: "", tabindex: "-1", "aria-hidden": "true" }), h("span", { class: "demo-typed" }, "Ana")),
            h("span", { class: "name demo-new" }, "Ana"),
          ),
          "✻ Reading the board…",
        ),
        row("codex", "gray", "eng2", "yoke-29w.9 · idle", false),
      ),
      pointer(),
    ),

  "agent-logos": () =>
    scene(
      "agent-logos",
      "Each agent shows its tool's logo, in its status colour",
      h(
        "ul",
        { class: "agents" },
        row("claude", "green", "Claude Code", "working"),
        row("codex", "amber", "Codex", "waiting on you"),
        row("gemini", "red", "Gemini", "stuck"),
        row("antigravity", "gray", "Antigravity", "idle", false),
        row("grok", "green", "Grok", "working"),
      ),
    ),

  "prompt-card": () =>
    scene(
      "prompt-card",
      "An agent's numbered prompt shown in the chat as an amber card with a button per option",
      h(
        "section",
        { class: "agent-prompt" },
        h("h3", {}, "eng1 is waiting on you"),
        h("pre", { class: "about" }, "rm -rf build/"),
        h("p", { class: "question" }, "Do you want to proceed?"),
        h(
          "div",
          { class: "options" },
          h("span", { class: "btn demo-yes" }, "1. Yes"),
          h("span", { class: "btn" }, "2. Yes, and don't ask again"),
          h("span", { class: "btn" }, "3. No"),
        ),
      ),
      pointer(),
    ),

  "draw-in-box": () => {
    const pen = h("span", { class: "vc-tool demo-pen" });
    pen.innerHTML = `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11 2.5l2.5 2.5L6 12.5 3 13l.5-3z"/></svg>`;
    const drawing = () => {
      const s = h("span", { class: "demo-drawing" });
      s.innerHTML = `<svg viewBox="0 0 120 70"><path d="M10 50 C24 14 40 12 48 38 S70 64 80 30 S104 12 110 26" fill="none" stroke="#15140f" stroke-width="3" stroke-linecap="round"/></svg>`;
      return s;
    };
    return scene(
      "draw-in-box",
      "The pen beside the message box opens a canvas; the drawing attaches to the message",
      h(
        "div",
        { class: "vc" },
        h(
          "div",
          { class: "vc-box" },
          h("div", { class: "attach-strip" }, h("span", { class: "attach-chip attach-image demo-chip" }, drawing())),
          h("div", { class: "vc-field" }, h("div", { class: "vc-text" }, h("span", { class: "demo-placeholder" }, "Here's the layout I mean"))),
          h("div", { class: "vc-row" }, h("span", { class: "vc-spacer" }), h("div", { class: "vc-tools" }, pen), h("span", { class: "vc-send" }, "Send")),
        ),
      ),
      h("div", { class: "demo-canvas" }, drawing(), h("span", { class: "btn primary demo-done" }, "Done")),
      pointer(),
    );
  },

  "label-filter": () => {
    const task = (id: string, title: string, label: string, column: "backlog" | "in_progress") =>
      h("li", { class: label === "voice" ? "demo-keep" : "demo-drop" }, h("span", { class: "chip", style: `--dot: ${pillDot(column)}` }, id), h("span", {}, title));
    return scene(
      "label-filter",
      "Clicking a label chip filters the board to tasks with that label, with a Clear bar",
      h(
        "div",
        { class: "board-view" },
        h("div", { class: "demo-labels" }, h("span", { class: "label-chip demo-voice" }, "voice"), h("span", { class: "label-chip" }, "ui"), h("span", { class: "label-chip" }, "size:S")),
        h("div", { class: "board-filter" }, "Showing tasks labelled", h("span", { class: "label-chip" }, "voice"), h("span", { class: "clear" }, "Clear")),
        h(
          "ul",
          { class: "demo-tasks" },
          task("yoke-7k2.4", "Detect when speech starts", "voice", "in_progress"),
          task("yoke-6bj", "Board drag and drop", "ui", "backlog"),
          task("yoke-7k2.6", "Scale the countdown", "voice", "backlog"),
          task("yoke-hpz.3", "Settings layout", "ui", "backlog"),
        ),
      ),
      pointer(),
    );
  },

  "needs-you": () =>
    scene(
      "needs-you",
      "A task that needs you shows an amber Needs you box with its instructions and Approve",
      h(
        "div",
        { class: "board-view" },
        h(
          "div",
          { class: "drawer" },
          h(
            "div",
            { class: "unblock needs-you" },
            h("h3", {}, "Needs you"),
            h("p", { class: "how" }, "Check the mock data in dev/memoryFixture.ts, then approve it."),
            h("div", { class: "unblock-actions" }, h("span", { class: "approve demo-approve" }, "Approve"), h("span", {}, "Open the file")),
          ),
          h("p", { class: "demo-approved" }, "Approved. The agent picks it up from here."),
        ),
      ),
      pointer(),
    ),

  "stop-bar": () =>
    scene(
      "stop-bar",
      "One key stops everything: the red bar says so, and Resume starts things again",
      h(
        "div",
        { class: "demo-window" },
        h("div", { class: "demo-keys", "aria-hidden": "true" }, h("kbd", {}, "⌃"), h("kbd", {}, "⌥"), h("kbd", {}, "⌘"), h("kbd", {}, ".")),
        h(
          "div",
          { class: "stop-bar" },
          h("strong", {}, "Everything is stopped"),
          h("span", { class: "spacer" }),
          h("span", { class: "stop-resume" }, "Resume"),
        ),
        h(
          "ul",
          { class: "agents" },
          row("claude", "green", "eng1", "✻ Writing tests…"),
          row("codex", "green", "eng2", "✻ Reading the board…"),
        ),
      ),
      pointer(),
    ),
};

// Line sketches for what the window can't show. Fixed drawings from this file.
const SKETCHES: Record<string, { label: string; svg: string }> = {
  "agent-terminal": {
    label: "Sketch: the live view's terminal button opens the agent's terminal in a tab of the drawer",
    svg: `<rect x="40" y="30" width="240" height="124" rx="6"/><path d="M40 52 H280"/><rect x="52" y="37" width="44" height="10" rx="3"/><rect x="102" y="37" width="44" height="10" rx="3"/><path d="M58 74 l8 6 -8 6 M74 86 H130"/><path d="M58 104 H200 M58 120 H160"/><path d="M58 136 H66"/>`,
  },
  "task-canvases": {
    label: "Sketch: a task holds several canvases, shown as thumbnails above its comments",
    svg: `<rect x="60" y="20" width="200" height="140" rx="6"/><path d="M76 38 H180"/><rect x="76" y="52" width="50" height="34" rx="4"/><rect x="134" y="52" width="50" height="34" rx="4"/><rect x="192" y="52" width="50" height="34" rx="4"/><path d="M84 76 q8 -14 16 -2 t16 -4 M142 78 l12 -14 12 14 M200 70 h34 M200 78 h22"/><path d="M76 104 H244 M76 120 H220 M76 136 H200"/>`,
  },
  memory: {
    label: "Sketch: Memory saves what the project learned, and says what to do when it's empty",
    svg: `<rect x="70" y="30" width="150" height="96" rx="6"/><rect x="90" y="48" width="150" height="96" rx="6" fill="#fff"/><path d="M106 70 H220 M106 86 H200 M106 102 H210 M106 118 H170"/><circle cx="226" cy="122" r="18" fill="#fff"/><path d="M239 135 l16 16"/>`,
  },
  "env-backup": {
    label: "Sketch: a project's .env files back up to a 1Password vault, and restore with Undo",
    svg: `<path d="M50 50 h50 l14 14 v66 h-64 z M100 50 v14 h14"/><path d="M60 82 h40 M60 96 h30 M60 110 h36"/><path d="M128 92 H178 M170 84 l8 8 -8 8"/><rect x="190" y="40" width="96" height="104" rx="8"/><circle cx="238" cy="92" r="26"/><circle cx="238" cy="92" r="6"/><path d="M238 66 v12 M238 106 v12 M212 92 h12 M252 92 h12"/>`,
  },
  "shared-canvas": {
    label: "Sketch: a room shares a task's canvas live, with each person's pointer and name",
    svg: `<rect x="30" y="20" width="260" height="140" rx="6"/><path d="M60 120 C90 60 130 60 150 100 S210 140 240 70"/><path d="M110 50 l0 16 4 -4 3 7 3 -1 -3 -7 h6 z"/><rect x="124" y="62" width="30" height="14" rx="3"/><path d="M220 104 l0 16 4 -4 3 7 3 -1 -3 -7 h6 z"/><rect x="234" y="116" width="30" height="14" rx="3"/>`,
  },
};

function sketch(id: string): HTMLElement | null {
  if (!Object.hasOwn(SKETCHES, id)) return null;
  const s = SKETCHES[id];
  const el = scene(id, s.label);
  el.classList.add("demo-sketch");
  // A fixed drawing from SKETCHES above.
  el.innerHTML = `<svg viewBox="0 0 320 180" fill="none" stroke="#15140f" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${s.svg}</svg>`;
  return el;
}

/** The demo `id` names, freshly built; null for an id this version doesn't have. */
export function demo(id: string): HTMLElement | null {
  return Object.hasOwn(SCENES, id) ? SCENES[id]() : sketch(id);
}

export const DEMO_IDS = [...Object.keys(SCENES), ...Object.keys(SKETCHES)];

/**
 * The banner over a section, by its key (sectionKey). None yet: the banners' drawing style is
 * still being chosen, and the slot they go in is already in place.
 */
export function sectionBanner(_key: string): HTMLElement | null {
  return null;
}
