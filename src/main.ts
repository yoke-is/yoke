import { loadProjects, onRender, refreshProject, selectedProject, state } from "./app";
import { h } from "./dom";
import { addForm } from "./components/addForm";
import { agentsPanel } from "./components/agentsPanel";
import { boardView } from "./components/boardView";
import { chatView } from "./components/chatView";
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
  else if (!p) main = h("main", { class: "empty" }, h("p", {}, "No projects yet. Add one to start."));
  else if (state.view === "board") main = boardView(p);
  else {
    main = chatView(p);
    panel = agentsPanel(p);
  }
  const focused = document.activeElement;
  root.replaceChildren(h("div", { class: `window${panel ? "" : " no-panel"}` }, sidebar(), toolbar(), main, panel));
  if (focused instanceof HTMLElement && focused.isConnected && focused !== document.activeElement) focused.focus();
}

onRender(render);

window.addEventListener("focus", () => {
  if (state.selected && state.mode.kind === "view") refreshProject(state.selected);
});

loadProjects();
