// What's new's demos: one small scene per feature, drawn with the app's own markup and
// CSS, so a demo looks like the window it shows. Release notes name a demo with
// `<!-- demo:ID -->` at the end of a bullet (see whatsNewLogic.ts); an id this version doesn't
// know shows no demo.

import "./whatsNewDemos.css";
import { pillDot } from "../boardLogic";
import { KINDS, type KindKey } from "../agentLogic";
import { h } from "../dom";
import { DemoDrawing, DemoPen, DemoPointer, trustedSvg } from "../trustedMarkup";
import { kindIcon } from "./kindIcon";

/** A cursor that moves and clicks along the scene's own keyframes. */
function pointer(): HTMLElement {
  const p = h("span", { class: "demo-pointer", "aria-hidden": "true" });
  // A fixed arrow, drawn here.
  p.append(trustedSvg(DemoPointer));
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
    pen.append(trustedSvg(DemoPen));
    const drawing = () => {
      const s = h("span", { class: "demo-drawing" });
      s.append(trustedSvg(DemoDrawing));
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
            h("p", { class: "how" }, "Look over the sample data the agent made, then approve it."),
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

/** The demo `id` names, freshly built; null for an id this version doesn't have. */
export function demo(id: string): HTMLElement | null {
  return Object.hasOwn(SCENES, id) ? SCENES[id]() : null;
}

export const DEMO_IDS = Object.keys(SCENES);
