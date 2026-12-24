// The demo: sample projects, a question and their chats, for someone with no Mac to pair yet.
// Everything it shows is written here, so it asks the app core for nothing and needs no network.
// It only shows: nothing in it can be answered, sent or stopped.

import { button, h } from "../dom";
import { askLine, projectLine, type Ask, type Project } from "./controlLogic";
import { TABS, type Tab } from "./shellLogic";
import "./demo.css";

interface Line {
  who: string;
  text: string;
}

const PROJECTS: Project[] = [
  { id: "demo-bakery", name: "Bakery website", agents: ["Maple", "Juniper", "Clover"] },
  { id: "demo-trail", name: "Trail map app", agents: ["Birch", "Fern"] },
  { id: "demo-news", name: "Weekly newsletter", agents: ["Wren"] },
];

const ASKS: Ask[] = [
  {
    id: "demo-ask",
    project: "demo-bakery",
    agent: "Maple",
    question: "Should the order form take same-day orders? I recommend no: the kitchen needs a day's notice.",
  },
];

const CHATS: Record<string, Line[]> = {
  "demo-bakery": [
    { who: "You", text: "Please add a page where customers can order cakes." },
    { who: "Maple", text: "On it. I'm building the order form, and Juniper is taking the photos page." },
    { who: "Juniper", text: "The photos page is ready. It loads in under a second on a phone." },
    { who: "Maple", text: ASKS[0].question },
  ],
  "demo-trail": [
    { who: "You", text: "The map feels slow when I zoom out." },
    { who: "Birch", text: "Found it: every trail was drawn again on each zoom. I'm fixing it now." },
    { who: "Fern", text: "I checked Birch's fix on 200 trails, and zooming is smooth." },
  ],
  "demo-news": [
    { who: "You", text: "Draft this week's issue from my notes." },
    { who: "Wren", text: "The draft is ready: three stories and a short introduction." },
  ],
};

/** The demo's page. It keeps its own place; `leave` is called when the person is done with it. */
export function createDemo(leave: () => void): HTMLElement {
  const el = h("div", { class: "phone demo" });
  let tab: Tab = "projects";
  let open: Project | null = null;

  const show = (to: Project | null) => {
    open = to;
    draw();
  };
  const go = (to: Tab) => {
    tab = to;
    show(null);
  };
  const row = (title: string, detail: string, project: Project) =>
    h(
      "li",
      {},
      button(
        [h("span", { class: "row-title" }, title), h("span", { class: "row-detail" }, detail)],
        () => show(project),
        "demo-row",
      ),
    );

  function list(): HTMLElement {
    if (tab === "waiting") {
      return h(
        "ul",
        { class: "rows", "aria-label": "Waiting on you" },
        ...ASKS.map((a) => {
          const l = askLine(a, PROJECTS);
          return row(l.question, l.where, PROJECTS.find((p) => p.id === a.project)!);
        }),
      );
    }
    return h(
      "ul",
      { class: "rows", "aria-label": "Projects" },
      ...PROJECTS.map((p) => {
        const l = projectLine(p);
        return row(l.name, l.detail, p);
      }),
    );
  }

  function chat(project: Project): HTMLElement {
    return h(
      "section",
      {},
      button("Back", () => show(null), "demo-back"),
      h(
        "ul",
        { class: "demo-chat", "aria-label": `${project.name} chat` },
        ...CHATS[project.id].map((m) =>
          h("li", {}, h("span", { class: "demo-who" }, m.who), h("p", {}, m.text)),
        ),
      ),
      h("p", { class: "demo-note" }, "Pair your Mac to work with your own agents."),
    );
  }

  function draw() {
    el.replaceChildren(
      h(
        "header",
        { class: "phone-head" },
        h(
          "div",
          { class: "head-row" },
          h("h1", {}, open?.name ?? TABS.find((t) => t.id === tab)!.label),
          button("Leave demo", leave, "demo-leave"),
        ),
        h("p", { class: "link" }, "Demo. These projects are samples, and you can only look."),
      ),
      h("main", { class: "phone-page" }, open ? chat(open) : list()),
      h(
        "nav",
        { class: "tabs", "aria-label": "Tabs" },
        // No Settings: pairing and signing in belong to the app itself.
        ...TABS.filter((t) => t.id !== "settings").map((t) => {
          const b = button(t.label, () => go(t.id), t.id === tab ? "tab on" : "tab");
          if (t.id === tab) b.setAttribute("aria-current", "page");
          return b;
        }),
      ),
    );
  }

  draw();
  return el;
}
