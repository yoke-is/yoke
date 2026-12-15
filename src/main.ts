import { allocationOverlay } from "./components/allocation";
import { notePlace } from "./nav";
import { limitBar, watchLimits } from "./components/limitBanner";
import { installCommandPalette } from "./commandPalette";
import { watchRelay, watchRooms } from "./room";
import { call, loadProjects, onRender, refreshProject, selectedProject, setMode, state, type GuestView } from "./app";
import { becomeGuest, watchGuest, watchJoinLinks, welcome } from "./guest";
import { refreshSetup, resumeSetup, setupView, startSetup } from "./setup";
import { button, h, keepingFocus } from "./dom";
import { keepingScroll } from "./scroll";
import { addForm } from "./components/addForm";
import { agentsPanel } from "./components/agentsPanel";
import { agentChatLogPanel, dropAgentChatLogs } from "./components/agentChatLogPanel";
import { deployView } from "./components/deployView";
import { shippedView } from "./components/shippedView";
import { boardView } from "./components/boardView";
import { leaveMemory, memoryView } from "./components/memoryView";
import { leaveLibrary, libraryView } from "./components/libraryView";
import { chatView, dropScrollers, tickClocks } from "./components/chatView";
import { chatHidden } from "./components/readAloudSwitch";
import { composerShown, dropComposers } from "./components/composer";
import { startAvailability } from "./availability";
import { chat, loadBots, startPolling } from "./chat";
import { noteSeen, watchBanners } from "./attention";
import { chatTaskPanel, clearChatTask } from "./components/chatTaskPanel";
import { onBoardTask, stopBoard } from "./board";
import { closeSettings, settingsView } from "./settings";
import { cachedForm, dropForms } from "./components/forms";
import { sidebar } from "./components/sidebar";
import { liveOverlay } from "./components/liveView";
import { loadAliases, startAutoRetire } from "./agents";
import { startLights } from "./statusLights";
import { buildBar, toolbar } from "./components/toolbar";
import { kitchensView, stopKitchens } from "./components/kitchensView";
import { installDragToChat } from "./drag/gesture";
import { updateSafety } from "./updateSafety";
import { startUpdates, updatePrompt, upgradeNoticeOpen, whatsNewModal } from "./components/versionLabel";
import { autonomyReviewCard } from "./components/autonomyReview";
import { reportModal } from "./components/reportProblem";
import { dialogOverlay } from "./components/dialogs";
import { loadPanes, paneHandle, showPanel } from "./components/panes";
import { loadPerson, signInOverlay } from "./signin";
import { logUiErrors } from "./uiErrors";
import { stopBar, watchStop } from "./stop";
import { installShortcuts, shortcutSheet } from "./shortcuts";

const root = document.getElementById("app")!;
let inSettings = false;
let settingsMain: HTMLElement | null = null;

function render() {
  keepingScroll(root, () => {
    renderWindow();
    const p = state.selected ?? "none";
    const screen = state.mode.kind === "settings" ? "settings" : state.role === "fresh" ? "welcome" : state.setup ? "setup" : ["settings", "add", "kitchens"].includes(state.mode.kind) ? state.mode.kind : `${state.view}:${p}`;
    const main = root.querySelector<HTMLElement>("main");
    if (main) main.dataset.scrollScope = screen;
    const side = root.querySelector<HTMLElement>(".side");
    if (side) side.dataset.scrollScope = "projects";
    const panel = root.querySelector<HTMLElement>(".panel");
    if (panel) panel.dataset.scrollScope = `agents:${p}`;
    for (const dialog of root.querySelectorAll<HTMLElement>('[role="dialog"]')) {
      const project = dialog.matches(".dialog, .live-view") ? p : "global";
      dialog.dataset.scrollScope = `dialog:${project}:${dialog.getAttribute("aria-label") ?? dialog.className}`;
    }
  });
}

function renderWindow() {
  // On every screen: whatever the window shows, a stop and its Resume are on it.
  const bar = stopBar();
  root.classList.toggle("is-stopped", bar !== null);
  const limits = limitBar();
  const top = [bar, limits].filter((x): x is HTMLElement => x !== null);
  root.classList.toggle("has-bar", top.length > 0);
  if (state.mode.kind !== "settings" && inSettings) {
    // However Settings was left (the breadcrumb, a project, Add project), pick up its bots;
    // a send that finds no bot checks again, in case a save was still landing.
    closeSettings();
    settingsMain = null;
    void loadBots();
  }
  inSettings = state.mode.kind === "settings";
  if (state.role === "fresh" && state.mode.kind !== "settings") {
    // The form's fields are kept between renders; so is the focus and caret in them.
    keepingFocus(() => root.replaceChildren(...top, ...[welcome(start), signInOverlay()].filter((x) => x !== null)));
    return;
  }
  if (state.setup && state.mode.kind !== "settings") {
    root.replaceChildren(...top, h("main", { class: "form-view welcome" }, setupView()));
    return;
  }
  // Building a view can move the focused element (the composer is one element, re-parented
  // each time), which blurs it, so focus is read before anything is built.
  keepingFocus(() => draw(top));
  noteSeen(chat.threads.keys());
  composerShown();
}

function draw(top: HTMLElement[]) {
  if (state.mode.kind === "view") dropForms();
  const p = selectedProject();
  if (!p || state.mode.kind !== "view" || state.view !== "chat") clearChatTask();
  let main: HTMLElement;
  let panel: HTMLElement | null = null;
  if (state.mode.kind === "settings") {
    main = settingsMain ??= h("main", { class: "form-view" }, settingsView(call));
  } else if (state.mode.kind === "add") main = h("main", { class: "form-view" }, cachedForm("add", addForm));
  else if (state.mode.kind === "kitchens") main = h("main", { class: "form-view" }, kitchensView());
  else if (!p)
    main = h(
      "main",
      { class: "empty" },
      h("p", {}, state.loaded ? "No projects." : "Loading…"),
      state.loaded && state.role !== "guest" ? button("Add project", () => setMode({ kind: "add" }), "btn primary") : null,
      // The way back to installing tools and opening a first kitchen.
      state.loaded ? button("Host setup", () => void startSetup(), "link") : null,
    );
  else if (state.view === "deploy" && state.role !== "guest") main = deployView(p);
  else if (state.view === "shipped" && state.role !== "guest") main = shippedView(p);
  else if (state.view === "board") main = boardView(p);
  else if (state.view === "library" && state.role !== "guest") main = libraryView(p);
  else if (state.view === "memory" && state.role !== "guest") main = memoryView(p);
  else main = chatView(p);
  if (p && state.mode.kind === "view" && (main.classList.contains("chat") || main.classList.contains("board"))) main.prepend(buildBar(p));
  // Replies queued for reading aloud belong to the chat on screen; any other view drops them.
  if (!main.classList.contains("chat")) chatHidden();
  // The open agent-to-agent chat log takes the right-hand column in any project view; a task
  // open beside Chat stays requested and comes back when the log closes.
  const side = p && state.mode.kind === "view" ? agentChatLogPanel(p) : null;
  if (side) panel = side;
  else if (p && main.classList.contains("chat")) panel = chatTaskPanel(p) ?? agentsPanel(p);
  // The board polls bd only while it's on screen.
  if (!main.classList.contains("board") && !panel?.classList.contains("task-panel")) stopBoard();
  if (!main.classList.contains("memory")) leaveMemory();
  if (!main.classList.contains("library")) leaveLibrary();
  if (state.mode.kind !== "kitchens") stopKitchens();
  const ids = new Set(state.projects.map((x) => x.id));
  dropComposers(ids);
  dropScrollers(ids);
  dropAgentChatLogs(ids);
  showPanel(!!panel && !side);
  // Pause toolbar dialogs during Settings without discarding their drafts; its own modals remain available.
  root.replaceChildren(
    ...top,
    h("div", { class: `window${panel ? "" : " no-panel"}${side ? " side-open" : ""}${panel?.classList.contains("task-panel") ? " with-task-panel" : ""}` }, sidebar(), toolbar(), main, panel, paneHandle("side"), panel && !side && !panel.classList.contains("task-panel") ? paneHandle("panel") : null, liveOverlay(), state.mode.kind === "settings" ? null : dialogOverlay(), allocationOverlay(), updatePrompt(), whatsNewModal(), autonomyReviewCard(upgradeNoticeOpen()), reportModal(), shortcutSheet(), signInOverlay()),
  );
  notePlace();
}

installCommandPalette();
logUiErrors();
onRender(render);
installShortcuts();
onBoardTask(notePlace);
loadPanes();

/** Start the window as a host or a guest; nothing reaches for tools before the mode is known. */
function start() {
  const loaded = loadProjects();
  startLights();
  startPolling();
  if (state.role === "guest") watchGuest();
  else {
    startAvailability();
    watchLimits();
    void loadAliases();
    // Its first sweep needs the project list.
    void loaded.then(startAutoRetire);
    watchRooms();
  }
  installDragToChat();
  watchBanners(() => chat.threads.keys());
}

async function boot() {
  const m = await call<{ mode: "host" | "guest" | "fresh"; room: GuestView | null }>("app_mode");
  // The viewer is known before the first render, so a guest's own messages are drawn as theirs.
  if (m.mode === "guest" && m.room) becomeGuest(m.room);
  else state.role = m.mode === "guest" ? "fresh" : m.mode;
  window.addEventListener("focus", () => {
    // Back from Claude's sign-in in Terminal.
    if (state.setup) void refreshSetup();
    if (state.role !== "fresh" && state.selected && state.mode.kind === "view") refreshProject(state.selected);
  });
  if (state.role === "fresh") render();
  else start();
  void watchJoinLinks();
  // A host that quit partway through setup gets the checklist again.
  if (state.role === "host") void resumeSetup();
  void startUpdates(updateSafety);
  watchStop();
  void loadPerson();
  watchRelay();
  setInterval(tickClocks, 1000);
}

void boot();
