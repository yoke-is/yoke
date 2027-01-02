import { pageDrawn, startUsage, usageNote } from "./usage";
import { markNarrowChat } from "./chatNarrow";
import { installPressHold } from "./pressHold";
import { startHandsPolling } from "./components/hands";
import { notePlace } from "./nav";
import { installNavGestures } from "./navGestures";
import { watchScroll } from "./navScroll";
import { ownerAskBar } from "./components/ownerAsk";
import { limitBar, setLimitAccountsFromSettings, setLimitMovePaused, setLimitSwitchAt, watchLimits } from "./components/limitBanner";
import { installCommandPalette, withChatSearch } from "./commandPalette";
import { watchRelay, watchRooms } from "./room";
import { call, loadProjects, onRender, refreshProject, selectedProject, setMode, state, type GuestView } from "./app";
import { registerSecretItemPublisher } from "./components/secretLinkButton";
import { keepThreadLinks } from "./threadLinks";
import { itemSharePublisher } from "./itemSharePublisher";
import { addOrJoin, askNameOnOpen, becomeGuest, finishCreate, landInBrowser, laterView, setBrowserStart, webStartShown, browserMacBanner, guestAddProject, guestBanner, openBrowserRoom, resumeBrowserJoin, tellShutOut, watchGuest, watchJoinLinks, welcome, invitations, loadInvitations } from "./guest";
import { waitingRoom } from "./components/waitingRoom";
import { callOwner, admittedOwner, featuresIn, guestHere, guestShutOut, guestWindow } from "./role";
import { browserGuest } from "./platform";
import { startTheme } from "./theme";
import { keepingPlace } from "./components/firstRun";
import { refreshSetup, resumeSetup, setupView, startSetup } from "./setup";
import { button, focusKeyed, h, keepingFocus, mount } from "./dom";
import { keepingScroll } from "./scroll";
import { addForm } from "./components/addForm";
import { agentsPanel, agentsPanelOpener, foldedRestarts } from "./components/agentsPanel";
import { agentChatLogPanel, dropAgentChatLogs } from "./components/agentChatLogPanel";
import { deployView } from "./components/deployView";
import { mergeQueueSection } from "./components/mergeQueue";
import { shippedView } from "./components/shippedView";
import { boardView } from "./components/boardView";
import { leaveMemory, memoryView } from "./components/memoryView";
import { leaveLibrary, libraryView } from "./components/libraryView";
import { chatView, dropScrollers, newChatView, threadsView, tickClocks } from "./components/chatView";
import { watchChannels } from "./components/channelsPanel";
import { newChatShown, threadsListed } from "./threadOpen";
import { chatHidden } from "./components/readAloudSwitch";
import { watchMentionsRead } from "./components/mentionReading";
import { composerShown, dropComposers } from "./components/composer";
import { startAvailability } from "./availability";
import { readsSame, shows } from "./arrivalRedraw";
import { catchUpShown, catchUpView, leaveCatchUp } from "./components/catchUpView";
import { chat, loadBots, noteDraw, startPolling, threadTurns, watchThreads } from "./chat";
import { noteSeen, openTaskChatWith, watchBanners } from "./attention";
import { chatAboutTask } from "./components/taskAsks";
import { leaveThread, threadPanel } from "./components/threadPanel";
import { chatTaskPanel, chatTaskRequest, clearChatTask, inboxTaskPanel, inboxTaskRequest } from "./components/chatTaskPanel";
import { leaveBoard, onBoardTask } from "./board";
import { inboxView, noteInboxSeen } from "./components/inboxView";
import { inboxCardOverlay } from "./components/inboxCard";
import { arrivalBar } from "./components/inboxArrival";
import { dmPanel } from "./components/dmPanel";
import { clearForSupport, supportDmPanel } from "./components/supportDmPanel";
import { offerSupportDm, startSupportPolling } from "./supportDm";
import { ticketPanel } from "./components/ticketPanel";
import { roomForTicket } from "./components/ticketRoom";
import { provideSelectionTicket, provideTicket, ticketAskedHere } from "./supportTicket";
import { startTicketPolling } from "./supportTickets";
import { agentPanel, keepAgentPanelFor } from "./components/agentPanel";
import { channelSettingsPanel, dropChannelSettings, keepChannelSettingsFor } from "./components/channelsPanel";
import { installPersonCard, redrawPersonCard } from "./components/personCard";
import { personPanel } from "./components/personPanel";
import { startDmPolling } from "./dm";
import { startCheckIns } from "./checkIns";
import { directoryView, leaveDirectory } from "./components/directoryView";
import { closeSettings, focusSettingsSection, settingsDrawn, settingsView } from "./settings";
import { OPEN_SETTINGS_EVENT } from "./settingsLink";
import { cachedForm, dropForms } from "./components/forms";
import { pendingJoin } from "./role";
import { sidebar } from "./components/sidebar";
import { madeBeforeBar } from "./components/madeBeforeHide";
import { markOnlyShown } from "./components/channelsPanel";
import { closesOnEscape } from "./components/sidePanel";
import { liveOverlay } from "./components/liveView";
import { loadAliases, loadFrontDesks, startAutoRetire } from "./agents";
import { startLights } from "./statusLights";
import { toolbar, withBuildBar } from "./components/toolbar";
import { installDragToChat } from "./drag/gesture";
import { updateSafety } from "./updateSafety";
import { startUpdates, updatePrompt, upgradeNoticeDue, upgradeNoticeOpen, whatsNewModal } from "./components/versionLabel";
import { autonomyReviewCard } from "./components/autonomyReview";
import { reportModal } from "./components/reportProblem";
import { copyLogsModal, offerCopyLogs } from "./components/copyLogs";
import { shortClipModal } from "./components/shortClip";
import { announceRestarts } from "./components/kitchenRestart";
import { dialogOverlay } from "./components/dialogs";
import { focusBefore, followModal, installControlKeys } from "./components/controlKeys";
import { agentsPanelCollapsed, loadPanes, paneHandle, showPanel, sideCollapsed } from "./components/panes";
import { profileOverlay } from "./profile";
import { loadPerson, signInOverlay, signedIn, signedInPerson } from "./signin";
import { logUiErrors } from "./uiErrors";
import { showWindowTitle } from "./windowTitle";
import { watchRepairs } from "./components/repairDialog";
import { stopBar, watchStop } from "./stop";
import { watchActions } from "./components/team";
import { installShortcuts, shortcutSheet } from "./shortcuts";
import { openSharedItem, watchSharedItemLinks } from "./sharedItemNavigation";
import type { BrowserSharedItem } from "./web/sharedItemLink";

const root = document.getElementById("app")!;
// The Mac window's minimum is 760px. The shared guest UI can go narrower in a browser.
const compactWidth = window.matchMedia?.("(max-width: 720px)");
type GuestPane = "projects" | "agents";
let guestPane: GuestPane | null = null;
let guestRoute: string | null = null;
const guestPaneButtons = new Map<GuestPane, HTMLButtonElement>();
let inSettings = false;
let settingsMain: HTMLElement | null = null;

function focusGuestPane(pane: GuestPane) {
  root.querySelector<HTMLElement>(`[aria-controls="guest-${pane}"]`)?.focus({ preventScroll: true });
}

function dismissGuestProjects() {
  if (guestPane !== "projects") return;
  guestPane = null;
  // Let the destination render first. A command that stays on this screen still closes Projects.
  queueMicrotask(() => {
    const toggle = guestPaneButtons.get("projects");
    if (!guestPane && toggle?.isConnected && toggle.getAttribute("aria-expanded") === "true") render();
  });
}

function guestPaneButton(pane: GuestPane, target: HTMLElement) {
  target.id = `guest-${pane}`;
  // Keep the focused button when polling redraws the header.
  let toggle = guestPaneButtons.get(pane);
  if (!toggle) {
    toggle = button(pane === "projects" ? "Projects" : "Agents", () => {
      guestPane = guestPane === pane ? null : pane;
      render();
    }, "guest-pane-toggle");
    toggle.setAttribute("aria-controls", target.id);
    focusKeyed(toggle, `guest-${pane}`);
    guestPaneButtons.set(pane, toggle);
  }
  toggle.setAttribute("aria-expanded", String(guestPane === pane));
  if (guestPane === pane) closesOnEscape(target, () => {
    guestPane = null;
    render();
    focusGuestPane(pane);
  });
  return toggle;
}

/** The parts of the window from its last draw, and what it was showing then. */
let drawn: { showing: string; main: HTMLElement; parts: Map<string, HTMLElement> } | null = null;
const showing = () => JSON.stringify([state.role, state.mode, state.view, state.selected]);

/** Whether the main view stays as it is for a draw whose only news `came` to threads it shows
 *  nothing of. */
function mainStays(came: ReadonlySet<string> | undefined): boolean {
  const p = state.selected;
  return !!came && !!p && state.mode.kind === "view" && drawn?.showing === showing() && drawn.main.isConnected
    && !shows(p, threadTurns(p), came);
}

/** `now`, or the same part from the last draw when only messages `came` since and it reads the
 *  same: nothing its controls act on changed, so it stays on the page. */
function settled<T extends HTMLElement | null>(parts: Map<string, HTMLElement>, name: string, came: ReadonlySet<string> | undefined, now: T): T {
  if (!now) return now;
  const was = drawn?.parts.get(name);
  // Named after a draw (`render`), so a new part has none yet.
  if (was?.dataset.scrollScope) now.dataset.scrollScope = was.dataset.scrollScope;
  const part = came && was && readsSame(was, now) ? was : now;
  parts.set(name, part);
  return part as T;
}

/** When the last draw had the window's parts ready and began putting them on the page. */
let builtAt = 0;

function render(came?: ReadonlySet<string>) {
  const began = performance.now();
  let drew = false;
  const focused = focusBefore();
  let building = 0;
  keepingScroll(root, () => {
    const start = performance.now();
    builtAt = 0;
    drew = renderWindow(came);
    building = (builtAt || performance.now()) - start;
    const p = state.selected ?? "none";
    const screen = state.mode.kind === "settings" ? "settings" : state.role === "fresh" ? "welcome" : inSetup() ? "setup" : ["settings", "add", "inbox", "people"].includes(state.mode.kind) ? state.mode.kind : `${state.view}:${p}`;
    const main = root.querySelector<HTMLElement>("main");
    if (main) main.dataset.scrollScope = screen;
    const side = root.querySelector<HTMLElement>(".side");
    if (side) side.dataset.scrollScope = "projects";
    const panel = root.querySelector<HTMLElement>(".panel:not(.task-panel)");
    if (panel) panel.dataset.scrollScope = `agents:${p}`;
    for (const dialog of root.querySelectorAll<HTMLElement>('[role="dialog"]')) {
      const project = dialog.matches(".dialog, .live-view") ? p : "global";
      dialog.dataset.scrollScope = `dialog:${project}:${dialog.getAttribute("aria-label") ?? dialog.className}`;
    }
  });
  // Once each part of the window has its name and its scroll.
  if (drew) notePlace();
  followModal(focused);
  announceRestarts(root);
  void askNameOnOpen().catch((e) => console.warn("Yoke: asking for a name:", e));
  noteDraw(performance.now() - began, chat.threads.get(state.selected ?? "")?.length ?? 0, building, document.hidden);
}

/** The setup checklist fills the window, but for Settings and Add project: an invite link opens the second. */
const inSetup = () => state.setup && state.mode.kind !== "settings" && state.mode.kind !== "add";

/** Draws the window; false for the welcome and setup screens, which are no place to come back to. */
function renderWindow(came?: ReadonlySet<string>): boolean {
  // On every screen: whatever the window shows, a stop and its Resume are on it.
  const bar = stopBar();
  root.classList.toggle("is-stopped", bar !== null);
  const limits = limitBar();
  // A guest in the browser holds no links of its own to list.
  const top = [browserGuest ? browserMacBanner() : null, browserGuest ? invitations(start) : null, bar, limits, ownerAskBar(), browserGuest ? null : madeBeforeBar()].filter((x): x is HTMLElement => x !== null);
  root.classList.toggle("has-bar", top.length > 0);
  if (state.mode.kind !== "settings" && inSettings) {
    // However Settings was left (the breadcrumb, a project, Add project), pick up its bots;
    // a send that finds no bot checks again, in case a save was still landing.
    closeSettings();
    settingsMain = null;
    void loadBots();
  }
  inSettings = state.mode.kind === "settings";
  // Signed in to the web app, the window is the app's own from the start, whether or not a project is open.
  const starting = state.role === "fresh" && state.mode.kind !== "settings" && !(browserGuest && signedInPerson());
  showWindowTitle(starting || inSetup() ? undefined : selectedProject());
  if (starting) {
    // The form's fields are kept between renders; so is the focus and caret in them.
    // The Sign in step stays on the page, or its error would be read out again on each redraw.
    keepingPlace(root, () => mount(root, [...top, welcome(start), signInOverlay()]));
    return false;
  }
  if (inSetup()) {
    keepingPlace(root, () => mount(root, [...top, setupView()]));
    return false;
  }
  // Building a view can move the focused element (the composer is one element, re-parented
  // each time), which blurs it, so focus is read before anything is built.
  // What is on screen is seen before the sidebar counts it, so the row being read shows no count.
  noteInboxSeen();
  keepingFocus(() => draw(top, came), drawn?.showing !== showing());
  noteSeen(chat.threads.keys());
  composerShown();
  return true;
}

function draw(top: HTMLElement[], came?: ReadonlySet<string>) {
  if (state.mode.kind !== "people") leaveDirectory();
  if (state.mode.kind === "view") dropForms();
  const chosen = selectedProject();
  // A project still on a Mac is only named here: nothing below can read it.
  const later = chosen?.on_mac ? chosen : undefined;
  const p = later ? undefined : chosen;
  const guest = guestHere();
  const inboxTask = inboxTaskRequest();
  const taskRequest = p && state.mode.kind === "view" && state.view !== "board" ? chatTaskRequest(p.id) : inboxTask;
  if (!taskRequest) clearChatTask();
  const waiting = p && guest && (state.view === "board" || state.view === "library") ? waitingRoom(p, state.view) : null;
  let main: HTMLElement;
  const joining = pendingJoin();
  const stays = mainStays(came);
  if (stays) main = drawn!.main;
  else if (state.mode.kind === "settings") {
    main = settingsMain ??= h("main", { class: "form-view" }, settingsView(call, setLimitSwitchAt, setLimitAccountsFromSettings, setLimitMovePaused));
    settingsDrawn();
  } else if (browserGuest && webStartShown()) main = welcome(start);
  else if (later) main = laterView(later);
  else if (state.mode.kind === "add") main = state.role === "guest"
    ? h("main", { class: "form-view" }, ...guestAddProject(() => startHosting(loadProjects())))
    : h("main", { class: "form-view" }, ...addOrJoin(state.mode.kind === "add" && state.mode.withoutAgents ? cachedForm("add-without-agents", () => addForm(true)) : cachedForm("add", () => addForm())));
  else if (state.mode.kind === "inbox" && state.role !== "guest") main = inboxView();
  else if (state.mode.kind === "people" && (state.role !== "guest" || featuresIn(state.selected).people)) main = directoryView();
  else if (!p)
    main = h(
      "main",
      { class: "empty" },
      h("p", {}, !state.loaded ? "Loading…"
        : joining ? joining.problem ?? "Opening your project…" : "No projects."),
      state.loaded && !browserGuest ? h("p", { class: "note" }, "You don't need agents to make a project.") : null,
      state.loaded ? button("Add project", () => setMode({ kind: "add" }), "btn primary") : null,
      // The way back to installing tools and opening a first kitchen.
      state.loaded && !browserGuest ? button("Bring your own agents", () => void startSetup(), "link") : null,
    );
  else if (state.view === "deploy" && !guest) main = deployView(p);
  else if (state.view === "shipped" && !guest) main = shippedView(p);
  else if (state.view === "deploy" && featuresIn(p.id).deploy) {
    main = h("main", { class: "deploy-view", "aria-label": "Ship" }, h("h2", {}, "Ship"),
      h("p", { class: "note" }, callOwner("Deploy settings for this project are on the owner’s Mac.", p.id)), mergeQueueSection(p.id));
  }
  else if (state.view === "shipped" && admittedOwner(p.id)) {
    main = h("main", { class: "form-view" }, h("h2", {}, "Use"), h("p", { class: "note" }, callOwner("Shipped products for this project are listed on the owner’s Mac.", p.id)));
  }
  else if (waiting && state.view === "board") main = h("main", { class: "board waiting-room" }, waiting);
  else if (waiting) main = h("main", { class: "form-view waiting-room" }, waiting);
  else if (state.view === "board") main = boardView(p);
  else if (state.view === "library") main = libraryView(p);
  else if (state.view === "catchup" && catchUpShown(p)) main = catchUpView(p);
  else if (state.view === "memory" && featuresIn(p.id).memory) main = memoryView(p);
  else markNarrowChat(main = threadsListed(p.id) ? threadsView(p) : newChatShown(p.id) ? newChatView(p) : chatView(p));
  if (!stays) withBuildBar(main, p);
  leaveCatchUp();
  // Chat has the guest's notice above its thread. Once the guest is shut out, every other view shows it too, for its Leave.
  if (!stays && p && guestShutOut(p.id) && state.mode.kind === "view" && !main.classList.contains("chat")) {
    const notice = guestBanner(p);
    // Below Build's bar, where Chat has it.
    const bar = main.querySelector(":scope > .build-bar");
    if (notice && bar) bar.after(notice);
    else if (notice) main.prepend(notice);
  }
  // Replies queued for reading aloud belong to the chat on screen; any other view drops them.
  if (!main.classList.contains("chat")) {
    chatHidden();
    leaveThread();
    dropChannelSettings();
    // So are the mentions being read there.
    watchMentionsRead(null, [], () => false);
  }
  // The log and the task take turns when both are requested. The task is laid over the normal view.
  // Settings and other modes leave it as it was: it shows again on the way back.
  // Each panel below is only asked while none before it shows, so one that closes when something else
  // changes is closed here, or where that change is made, never only in its own function.
  if (p) {
    keepAgentPanelFor(p.id);
    keepChannelSettingsFor(p.id);
  }
  // A conversation with the Yoke team belongs to no project, so it shows with none on screen too.
  const side = state.mode.kind !== "view" ? (p && ticketAskedHere() ? ticketPanel(p) : null) : !p ? supportDmPanel() : agentChatLogPanel(p) ?? personPanel(p) ?? agentPanel(p) ?? supportDmPanel() ?? dmPanel(p) ?? (main.classList.contains("chat") ? channelSettingsPanel(p) : null) ?? ticketPanel(p);
  markOnlyShown(main, side?.dataset.panel);
  // A narrow guest window opens and closes its Agents pane from the bar already, so it has no fold.
  const compact = guestWindow() && compactWidth?.matches === true;
  // Folded away, the panel the chat would show gives its place to a button in the chat's own bar.
  const folded = !side && !!p && main.classList.contains("chat") && !compact && agentsPanelCollapsed();
  const parts = new Map<string, HTMLElement>();
  const panel = settled(parts, "side", came, side) ?? settled(parts, "agents", came, p && main.classList.contains("chat") && !folded ? agentsPanel(p) : null);
  const taskPanel = inboxTask ? inboxTaskPanel() : p && taskRequest && !side ? chatTaskPanel(p) : null;
  const thread = p && main.classList.contains("chat") ? threadPanel(p, side ? `${side.dataset.panel}|${side.getAttribute("aria-label")}` : "") : null;
  if (p && guest && state.mode.kind === "view") {
    main.dataset.askProject = p.id;
    if (panel) panel.dataset.askProject = p.id;
    if (taskPanel) taskPanel.dataset.askProject = p.id;
    if (thread) thread.dataset.askProject = p.id;
  }
  // The board polls bd only while it's on screen.
  if ((waiting || !main.classList.contains("board")) && !taskPanel) leaveBoard();
  if (!main.classList.contains("memory")) leaveMemory();
  if (!main.classList.contains("library")) leaveLibrary();
  const ids = new Set(state.projects.map((x) => x.id));
  dropComposers(ids);
  dropScrollers(ids);
  dropAgentChatLogs(ids);
  showPanel(!!panel && !side, !!side);
  const route = compact ? JSON.stringify([state.selected, state.view, state.mode.kind]) : null;
  // History and keyboard navigation also reveal the new destination. Poll redraws keep the pane.
  if (guestPane === "projects" && guestRoute !== route) guestPane = null;
  guestRoute = route;
  const nav = compact ? sidebar((go) => {
    dismissGuestProjects();
    // The drawer closes, so focus goes to the header's button; what `go` opens (a dialog) can take it from there.
    focusGuestPane("projects");
    go();
  }, dismissGuestProjects, true) : settled(parts, "sidebar", came, sidebar());
  withChatSearch(main);
  // On the row the panel's own title takes, one below the app bar, so folding moves the counts along
  // it. It stays with a task or a thread open: those start below this row while it is here (--over-top).
  const opener = settled(parts, "agents opener", stays ? came : undefined, folded && p ? agentsPanelOpener(p) : null);
  const chatBar = main.querySelector<HTMLElement>(":scope > .build-bar");
  const last = chatBar?.querySelector(":scope > .agents-panel-open");
  if (last && last !== opener) last.remove();
  if (chatBar && opener && opener.parentElement !== chatBar) chatBar.append(opener);
  const bar = compact ? toolbar() : settled(parts, "toolbar", came, toolbar());
  if (compact) {
    const agents = side ? null : panel;
    // The log opens from the Agents pane, which comes back when it closes.
    if (!agents && !side && guestPane === "agents") guestPane = null;
    const projectsOpen = guestPane === "projects";
    const panelOpen = !projectsOpen && !taskPanel && !!(side || (agents && guestPane === "agents"));
    const taskOpen = !projectsOpen && !!taskPanel;
    // Keep the thread laid out so opening a pane preserves its scroll position and draft.
    const threadOpen = !projectsOpen && !panelOpen && !taskOpen && !!thread;
    if (thread) thread.inert = !threadOpen;
    main.inert = projectsOpen || panelOpen || taskOpen || threadOpen;
    nav.inert = !projectsOpen;
    if (panel) panel.inert = !panelOpen;
    if (taskPanel) taskPanel.inert = !taskOpen;
    bar.append(guestPaneButton("projects", nav));
    if (agents && !taskPanel) bar.append(guestPaneButton("agents", agents));
    bar.addEventListener("click", (event) => {
      if (event.target instanceof Element && event.target.closest(".view-toggle button")) dismissGuestProjects();
    }, { capture: true });
  } else {
    main.inert = false;
    if (panel) panel.inert = false;
    if (taskPanel) taskPanel.inert = false;
    if (thread) thread.inert = false;
  }
  const className = `window${panel ? "" : " no-panel"}${side ? " side-open" : ""}${taskPanel ? " with-task-panel" : ""}${compact ? " compact-guest" : ""}`;
  const beforeDialog = [
    compact ? bar : nav, compact ? nav : bar, arrivalBar(p), main, panel, thread, taskPanel,
    settled(parts, "side handle", came, compact || sideCollapsed() ? null : paneHandle("side")), settled(parts, "panel handle", came, !compact && panel && !side ? paneHandle("panel") : null), liveOverlay(),
  ];
  // Pause toolbar dialogs during Settings without discarding their drafts; its own modals remain available,
  // Add agents opened from its Mac setup among them.
  const dialog = dialogOverlay(state.mode.kind === "settings");
  pageDrawn();
  const autonomyCard = autonomyReviewCard(upgradeNoticeOpen());
  const afterDialog = [
    inboxCardOverlay(), updatePrompt(), whatsNewModal(), autonomyCard, usageNote(upgradeNoticeDue() || upgradeNoticeOpen() || !!autonomyCard),
    reportModal(), copyLogsModal(), shortClipModal(), shortcutSheet(), profileOverlay(), signInOverlay(),
  ];
  // What a redraw keeps stays mounted: detaching a native select closes its menu even if focus is
  // restored afterward, and detaching the chat's thread resets its scroll and stops the reader's.
  const frame = root.querySelector<HTMLElement>(":scope > div.window") ?? h("div", {});
  frame.className = className;
  // Folded away, the panel draws no note of a failed restart, so `announceRestarts` reads these.
  const unseen = folded && p ? foldedRestarts(p) : [];
  builtAt = performance.now();
  mount(frame, [...beforeDialog, dialog, ...afterDialog, ...unseen]);
  mount(root, [...top, frame]);
  drawn = { showing: showing(), main, parts };
  redrawPersonCard();
}

if (!browserGuest) installCommandPalette(dismissGuestProjects);
logUiErrors();
onRender(render);
installPressHold(document);
installControlKeys();
installPersonCard();
// A "Settings → …" link in one of Yoke's own messages opens that section.
window.addEventListener(OPEN_SETTINGS_EVENT, (event) => {
  setMode({ kind: "settings" });
  focusSettingsSection(String((event as CustomEvent).detail));
});
// File drops belong to the controls that accept them. Elsewhere they must not navigate the window.
function preventFileNavigation(event: DragEvent) {
  if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
}
document.addEventListener("dragover", preventFileNavigation);
document.addEventListener("drop", preventFileNavigation);
compactWidth?.addEventListener("change", () => {
  guestPane = null;
  if (guestWindow()) render();
});
watchScroll();
if (!browserGuest) {
  installShortcuts();
  installNavGestures();
}
onBoardTask(notePlace);
loadPanes();

let browserSharedItem: BrowserSharedItem | null = null;

function openReadySharedItem(room: GuestView) {
  if (!browserSharedItem) return;
  if (room.room !== browserSharedItem.project || room.removed || room.deleted || room.left_org) {
    browserSharedItem = null;
    return;
  }
  if (!room.connected || !room.admitted) return;
  if (openSharedItem(browserSharedItem)) browserSharedItem = null;
}

/** Start the window as a host or a guest; nothing reaches for tools before the mode is known. */
function start() {
  const loaded = loadProjects();
  startLights();
  startPolling();
  startCheckIns();
  startDmPolling();
  provideTicket(roomForTicket);
  provideSelectionTicket(roomForTicket);
  // The browser's web app can't reach these commands (src/web/tauri.ts), so it offers none.
  if (!browserGuest) {
    void startUsage();
    offerSupportDm(clearForSupport);
    offerCopyLogs();
    startSupportPolling(() => signedInPerson()?.user_id ?? null);
    startTicketPolling(() => signedInPerson()?.user_id ?? null);
  }
  startHandsPolling();
  if (state.joined.length) watchGuest(browserGuest ? openReadySharedItem : undefined);
  if (state.role !== "guest") startHosting(loaded);
  openTaskChatWith(chatAboutTask);
  watchBanners(() => chat.threads.keys());
  return loaded;
}

function startHosting(loaded: Promise<unknown>) {
  startAvailability();
  watchLimits();
  void loadAliases();
  void loadFrontDesks();
  // Its first sweep needs the project list.
  void loaded.then(startAutoRetire);
  watchRooms();
}

/** How long the web app's first draw waits to hear who is signed in. */
const PERSON_WAIT = 3_000;

async function boot() {
  startTheme(browserGuest ? undefined : (theme) => void call("set_theme", { theme }).catch((e) => console.warn("couldn't set the window's theme", e)));
  const m = await call<{ mode: "host" | "guest" | "fresh"; rooms: GuestView[] }>("app_mode");
  // A guest whose room couldn't be opened chooses again.
  state.role = m.mode === "guest" ? "fresh" : m.mode;
  // The viewer is known before the first render, so a guest's own messages are drawn as theirs.
  m.rooms.forEach(becomeGuest);
  // A project this window left on its own before reloading: say why it's gone.
  tellShutOut();
  if (browserGuest) {
    // The project just opened, not the first listed, which may still be on a Mac.
    if (m.rooms[0]) state.selected = m.rooms[0].room;
    setBrowserStart(start);
    const person = loadPerson();
    if (state.role === "fresh") {
      // Who is signed in decides the whole window, so it is drawn once that is known, or soon after.
      await Promise.race([person, new Promise((done) => setTimeout(done, PERSON_WAIT))]);
      // A sign-in read later than that can change the account while the list is asked for.
      const list = () => call<typeof state.projects>("list_projects");
      state.projects = await list().catch(list);
      state.loaded = true;
      landInBrowser();
      render();
    } else start();
    void loadInvitations();
    window.addEventListener("focus", () => void loadInvitations());
    await Promise.all([watchJoinLinks(), person]);
    const target = await call<BrowserSharedItem | null>("web_shared_item", { signedIn: !!signedInPerson() });
    if (target) {
      signedIn("open the shared item", () => {
        const needsStart = state.role === "fresh";
        void openBrowserRoom(target.project, () => {
          browserSharedItem = target;
          const loaded = needsStart ? start() : loadProjects();
          if (state.joined.length) openReadySharedItem(state.joined[0]);
          void loaded.then(() => {
            if (state.joined.length) openReadySharedItem(state.joined[0]);
          });
        });
      });
    } else {
      const invite = await call<string | null>("web_resume_join");
      if (invite) {
        const needsStart = state.role === "fresh";
        resumeBrowserJoin(root, invite, () => void (needsStart ? start() : loadProjects()));
      } else finishCreate();
    }
    watchRelay();
    setInterval(tickClocks, 1000);
    return;
  }
  registerSecretItemPublisher(itemSharePublisher);
  keepThreadLinks();
  // From the first run on: with no project open yet, a drag says why it takes no picture.
  installDragToChat();
  window.addEventListener("focus", () => {
    // Back from Claude's sign-in in Terminal.
    if (state.setup) void refreshSetup();
    if (state.role !== "fresh" && state.selected && state.mode.kind === "view") refreshProject(state.selected);
  });
  const projects = state.role === "fresh" ? Promise.resolve(render()) : start();
  void watchJoinLinks();
  // A host that quit partway through setup gets the checklist again.
  if (state.role === "host") void resumeSetup();
  void startUpdates(updateSafety);
  watchStop();
  watchRepairs();
  watchChannels();
  watchThreads();
  watchActions();
  const person = loadPerson();
  void watchSharedItemLinks(Promise.allSettled([projects, person]));
  watchRelay();
  setInterval(tickClocks, 1000);
}

void boot();
