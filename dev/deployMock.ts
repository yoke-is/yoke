import { button, h } from "../src/dom";
import { HOOLI_BEADS } from "./memoryFixture";
import "./deployMock.css";

export const STAGES = ["Opened", "Reviewed", "Checks", "Queue", "Merged", "Live"] as const;
type Stage = typeof STAGES[number];
export interface DeployRow {
  pr: number; task: string; agent: string; stage: Stage; review: string; checks: string; queue: string; detail: string;
}
export const HOOLI_DEPLOYS: DeployRow[] = [
  { pr: 128, task: "srch-52", agent: "query", stage: "Opened", review: "Pending", checks: "Waiting", queue: "—", detail: "Opened 4 minutes ago · waiting for review" },
  { pr: 127, task: "srch-44", agent: "crawler", stage: "Reviewed", review: "Changes requested", checks: "Passed · 8/8", queue: "—", detail: "Blocking probe: crawl budget exceeded for news sites" },
  { pr: 126, task: "srch-43", agent: "tests", stage: "Checks", review: "Passed", checks: "Running · 6/8", queue: "—", detail: "Integration tests are running" },
  { pr: 125, task: "srch-42", agent: "ranker", stage: "Queue", review: "Passed", checks: "Passed · 8/8", queue: "#2", detail: "Waiting behind one pull request · queue checks pending" },
  { pr: 124, task: "srch-45", agent: "ranker", stage: "Merged", review: "Passed", checks: "Passed · 8/8", queue: "Complete", detail: "Merged 18 minutes ago · not included in the live release" },
  { pr: 123, task: "srch-43", agent: "tests", stage: "Live", review: "Passed", checks: "Passed · 8/8", queue: "Complete", detail: "Live in Search v2.8.0 · deployed 42 minutes ago" },
];
const pill = (text: string) => h("span", { class: "deploy-pill" }, text);

/** A browser-only prototype: every transition is confined to this DOM and its fixture copy. */
export function deployMock(rows = HOOLI_DEPLOYS): HTMLElement {
  const data = rows.map(r => ({ ...r }));
  const main = h("main", { class: "deploy-mock", "aria-label": "Deploy prototype" });
  const draw = () => {
    const merged = data.filter(r => r.stage === "Merged");
    const release = button("Release", () => {
      for (const r of merged) { r.stage = "Live"; r.detail = "Live in simulated Search v2.8.1 · released just now"; }
      draw();
    }, "deploy-release");
    main.replaceChildren(
      h("div", { class: "deploy-heading" }, h("div", {}, h("h2", {}, "From pull request to live"), h("p", {}, "Hooli / Search · GitHub Releases · production")), pill("Prototype · sample data")),
      h("section", { class: "deploy-banner", "aria-live": "polite" },
        h("div", {}, h("strong", {}, merged.length ? `${merged.length} merged but not live` : "Every merged change is live"), h("p", {}, merged.length ? "Search v2.8.0 is live. Release the merged change when you're ready." : "Simulated release complete. No GitHub or deployment action was performed.")),
        merged.length ? release : null),
      h("ol", { class: "deploy-stages", "aria-label": "Delivery stages" }, ...STAGES.map(s => h("li", {}, h("strong", {}, String(data.filter(r => r.stage === s).length)), s))),
      h("div", { class: "deploy-table-wrap" }, h("table", {},
        h("thead", {}, h("tr", {}, ...["Pull request", "Stage", "roborev", "CI checks", "Merge queue"].map(x => h("th", { scope: "col" }, x)))),
        h("tbody", {}, ...data.map(r => {
          const task = HOOLI_BEADS.find(b => b.id === r.task)!;
          const stage = h("span", { class: `deploy-stage${r.review === "Changes requested" ? " needs-work" : ""}` }, r.stage);
          return h("tr", { "data-pr": String(r.pr), "data-stage": r.stage },
            h("td", {}, h("strong", {}, task.title), h("div", { class: "deploy-refs" }, pill(`PR #${r.pr}`), pill(`task-${r.task}`), pill(r.agent)), h("p", {}, r.detail)),
            h("td", {}, stage), h("td", {}, r.review), h("td", {}, r.checks), h("td", {}, r.queue));
        })))),
      h("p", { class: "deploy-footnote" }, "Review and CI are separate gates. Merged does not mean live. Release simulates a deployment in this preview only."),
    );
  };
  draw();
  return main;
}

export function mountDeployMock() {
  const modes = h("div", { class: "modes view-toggle", "aria-label": "View" });
  for (const v of ["Chat", "Board", "Memory", "Deploy"]) {
    const tab = button(v, () => {
      if (v === "Deploy") return;
      localStorage.setItem("yoke.view", v.toLowerCase());
      location.href = "/dev/mock.html?hooli=1";
    });
    tab.setAttribute("aria-pressed", String(v === "Deploy"));
    modes.append(tab);
  }
  const side = h("aside", { class: "deploy-sidebar" }, h("h1", {}, "Yoke"), h("small", {}, "PROJECTS"), h("div", { class: "deploy-project" }, "Hooli / Search"), h("p", {}, "Concierge · 5 agents"), h("small", {}, "BROWSER PREVIEW"), h("p", {}, "Fictional project. No live actions."));
  document.querySelector("#app")!.replaceChildren(h("div", { class: "window no-panel" }, side, h("header", { class: "app-bar" }, h("h1", {}, "Search"), modes), deployMock()));
}
