import { watchRooms } from "./room";
import { call, loadProjects, onRender, setMode, refreshProject, selectedProject, state } from "./app";
import { h } from "./dom";
import { addForm } from "./components/addForm";
import { agentsPanel } from "./components/agentsPanel";
import { boardView } from "./components/boardView";
import { chatView, dropScrollers, tickClocks } from "./components/chatView";
import { dropComposers } from "./components/composer";
import { loadBots, startPolling } from "./chat";
import { stopBoard } from "./board";
import { closeSettings, settingsView } from "./settings";
import { cachedForm, dropForms } from "./components/forms";
import { sidebar } from "./components/sidebar";
import { liveOverlay } from "./components/liveView";
import { loadAliases } from "./agents";
import { startLights } from "./statusLights";
import { toolbar } from "./components/toolbar";
import { installDragToChat } from "./drag/gesture";
import { startUpdates, updatePrompt } from "./components/versionLabel";

const root = document.getElementById("app")!;
let inSettings = false;

function render() {
  if (state.mode.kind === "view" || state.mode.kind === "confirm-remove") dropForms();
  const p = selectedProject();
  let main: HTMLElement;
  let panel: HTMLElement | null = null;
  if (state.mode.kind !== "settings" && inSettings) {
    // However Settings was left (Done, a project, Add project), pick up its bots;
    // a send that finds no bot checks again, in case a save was still landing.
    closeSettings();
    void loadBots();
  }
  inSettings = state.mode.kind === "settings";
  if (state.mode.kind === "settings") {
    main = h("main", { class: "form-view" }, settingsView(call, () => setMode({ kind: "view" })));
  } else if (state.mode.kind === "add") main = h("main", { class: "form-view" }, cachedForm("add", addForm));
  else if (!p) main = h("main", { class: "empty" }, h("p", {}, state.loaded ? "No projects yet. Add one to start." : "Loading…"));
  else if (state.view === "board") main = boardView(p);
  else {
    main = chatView(p);
    panel = agentsPanel(p);
  }
  // The board polls bd only while it's on screen.
  if (!main.classList.contains("board")) stopBoard();
  const ids = new Set(state.projects.map((x) => x.id));
  dropComposers(ids);
  dropScrollers(ids);
  const focused = document.activeElement;
  root.replaceChildren(h("div", { class: `window${panel ? "" : " no-panel"}` }, sidebar(), toolbar(), main, panel, liveOverlay(), updatePrompt()));
  if (focused instanceof HTMLElement && focused.isConnected && focused !== document.activeElement) focused.focus();
}

onRender(render);

window.addEventListener("focus", () => {
  if (state.selected && state.mode.kind === "view") refreshProject(state.selected);
});

loadProjects();
void loadAliases();
startLights();
startPolling();
watchRooms();
installDragToChat();
void startUpdates();
setInterval(tickClocks, 1000);
