import { loadProjects, onRender, refreshProject, selectedProject, state } from "./app";
import { h } from "./dom";
import { addForm } from "./components/addForm";
import { agentsPanel } from "./components/agentsPanel";
import { boardView } from "./components/boardView";
import { chatView, dropScrollers, tickClocks } from "./components/chatView";
import { dropComposers } from "./components/composer";
import { startPolling } from "./chat";
import { cachedForm, dropForms } from "./components/forms";
import { sidebar } from "./components/sidebar";
import { toolbar } from "./components/toolbar";

const root = document.getElementById("app")!;

function render() {
  if (state.mode.kind === "view" || state.mode.kind === "confirm-remove") dropForms();
  const p = selectedProject();
  let main: HTMLElement;
  let panel: HTMLElement | null = null;
  if (state.mode.kind === "add") main = h("main", { class: "form-view" }, cachedForm("add", addForm));
  else if (!p) main = h("main", { class: "empty" }, h("p", {}, state.loaded ? "No projects yet. Add one to start." : "Loading…"));
  else if (state.view === "board") main = boardView(p);
  else {
    main = chatView(p);
    panel = agentsPanel(p);
  }
  const ids = new Set(state.projects.map((x) => x.id));
  dropComposers(ids);
  dropScrollers(ids);
  const focused = document.activeElement;
  root.replaceChildren(h("div", { class: `window${panel ? "" : " no-panel"}` }, sidebar(), toolbar(), main, panel));
  if (focused instanceof HTMLElement && focused.isConnected && focused !== document.activeElement) focused.focus();
}

onRender(render);

window.addEventListener("focus", () => {
  if (state.selected && state.mode.kind === "view") refreshProject(state.selected);
});

loadProjects();
startPolling();
setInterval(tickClocks, 1000);
