import { appModals } from "./components/modal";
import { catchUpShown, openCatchUp } from "./components/catchUpView";
import { browserGuest } from "./platform";
import "./commandPalette.css";
import { call, select, selectedProject, setMode, setView, state } from "./app";
import { agents } from "./agents";
import { oneKeyOn } from "./oneKey";
import { shortcut } from "./shortcutsLogic";
import { agentName, stateWord } from "./agentLogic";
import { beadLabel, type Bead } from "./boardLogic";
import { button, focusAgain, focusKeyed, h } from "./dom";
import { Bot, CornerDownRight, Folder, Hash, Inbox, MessageSquare, MessagesSquare, Search, Settings, SquareCheck, User } from "lucide";
import type { Icon } from "./components/icons";
import { icon } from "./components/icons";
import { byKind, MESSAGE_LIMIT, messageMatches, PALETTE_SETTINGS, paletteMatches, snippet, type MessageFilter, type PaletteEntry } from "./commandPaletteLogic";
import { isFiltering, keeps, parseSearch, TOGGLES, withoutThread, type Filters, type Toggle } from "./messageFilterLogic";
import { chat } from "./chat";
import { knownMentions, ownHandles, selfHandles, showInChat } from "./components/chatView";
import { channelsOf, hasChannels, showChannel } from "./components/channelsPanel";
import { openPerson } from "./components/directoryOpen";
import { channelTag } from "./channelsLogic";
import { personKey } from "./directoryLogic";
import { shortDate } from "./mentionMenuLogic";
import { isPersonMention } from "./peopleMentionLogic";
import { openProjectTask } from "./components/chatTaskPanel";
import { openDialog } from "./components/dialogs";
import { openLive } from "./components/liveView";
import { AGENT_CHAT_LOG_TITLE, openAgentChatLog } from "./components/agentChatLogPanel";
import { keepInlineSketch } from "./components/inlineSketch";
import { currentInbox, hasAgentTalk, searchInbox, unreadCount } from "./components/inboxView";
import { openReport } from "./components/reportProblem";
import { openShortClip } from "./components/shortClip";
import { pointTo } from "./components/activeOption";
import { openCopyLogs } from "./components/copyLogs";
import { focusSettingsSection } from "./settings";
import { botAliases, type BotSettings } from "./bots";
import { ownProjectOpen } from "./components/keepImproving";
import { aiStatusNow, readStatus } from "./components/listenButton";
import { readAloudShown } from "./readAloudSettings";
import { sharingShown } from "./sharingSettings";
import { hasVoice } from "./talkKeySettings";
import { readVoiceprint } from "./voiceprint";
import { usageAvailable } from "./usage";
import { featuresIn, ownProjects, roleIn, viewerIn } from "./role";
import { spelled } from "./spelledName";
import { isMine, type Author, type Turn } from "./thread";

interface Palette {
  el: HTMLElement; input: HTMLInputElement; list: HTMLElement; status: HTMLElement;
  entries: PaletteEntry[]; results: PaletteEntry[]; selected: number; explicitSelection: boolean; returnTo: HTMLElement | null;
  pending: Set<string>; failed: Map<string, string>;
  beforeActivate?: () => void;
  /** The toggles pressed; one typed as a modifier is in the search itself. */
  on: Set<Toggle>;
  filters: HTMLElement;
  messagesOnly: boolean;
}
let palette: Palette | null = null;
const headings = { project: "Projects", task: "Tasks", person: "People", agent: "Agents", chat: "Chats", "agent-log": "Agent conversations", setting: "Settings", action: "Actions", inbox: "Inbox", message: "Messages" };
/** Each kind's icon, as the @ menu draws its rows. */
const icons: Record<keyof typeof headings, Icon> = {
  project: Folder, task: SquareCheck, person: User, agent: Bot, chat: Hash, "agent-log": MessagesSquare,
  setting: Settings, action: CornerDownRight, inbox: Inbox, message: MessageSquare,
};
/** The text each message result was found in, for its snippet. */
const found = new Map<string, string>();
/** Task rows before message hits; every remaining task is still listed below them. */
const TASK_PREVIEW = 3;

/** The Settings sections not everyone has, and whether this person's Settings shows each: its own condition. */
const SOMETIMES: Record<string, () => Promise<boolean>> = {
  "Keep improving": async () => !!ownProjectOpen(),
  Concierge: async () => !!ownProjectOpen(),
  Sharing: () => sharingShown(call),
  // The last status read: reading it again asks Yoke's server for the credits.
  "Read aloud": async () => readAloudShown(call, aiStatusNow() ?? (await readStatus(), aiStatusNow())),
  "Your voice": () => readVoiceprint(call).then(() => true),
  "Push to talk": () => hasVoice(call),
  // The Macs it lists are those that run a project; its own read asks each of them over SSH.
  "Accounts on your other Macs": async () => ownProjects().some((p) => p.kitchen.host !== "local"),
  "Anonymous usage": async () => usageAvailable(),
  "Try a bot": () => call<{ bots?: BotSettings }>("get_settings", {}).then((d) => botAliases(d?.bots).length > 0),
};
const settingEntry = (section: string, keywords: string): PaletteEntry => ({ id: `setting:${section}`, label: section, detail: "Setting", keywords, target: { kind: "setting", section } });

function destinations(): PaletteEntry[] {
  const entries: PaletteEntry[] = [];
  for (const p of state.projects) {
    entries.push({ id: `project:${p.id}`, label: p.name, detail: p.kitchen.host === "local" ? "" : p.kitchen.host, keywords: `${p.subtitle ?? ""} ${p.folder}`, target: { kind: "project", project: p.id } });
    const st = state.status.get(p.id);
    if (roleIn(p.id) === "host" && st && typeof st === "object" && "agents" in st) for (const a of st.agents) {
      entries.push({ id: `agent:${p.id}:${a.name}`, label: agentName(p, a, agents.aliases[p.id]), detail: `${p.name} · ${stateWord(a)}`, keywords: `${a.name} ${a.backend ?? ""}`, target: { kind: "agent", project: p.id, agent: a.name } });
    }
    // The log's way in, for the person's other Macs' own logs too. It opens beside any view.
    if (hasAgentTalk(p.id)) {
      const n = unreadCount(p.id, "agents");
      entries.push({ id: `agent-log:${p.id}`, label: p.name, detail: n ? `${AGENT_CHAT_LOG_TITLE} · ${n} new` : AGENT_CHAT_LOG_TITLE, keywords: "agent conversations agents talk", target: { kind: "agent-log", project: p.id } });
    }
  }
  const action = (id: string, label: string, detail = "Action", keywords = "") => entries.push({ id: `action:${id}`, label, detail, keywords, target: { kind: "action", action: id } });
  const p = selectedProject();
  if (p) {
    // The open project's people and chats, as its @ menu offers them. A person's page is the host's.
    if (roleIn(p.id) === "host") {
      const seen = new Set<string>();
      for (const m of knownMentions(p).filter(isPersonMention)) {
        const key = personKey({ you: m.person.self, id: m.person.id, name: m.person.name });
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push({ id: `person:${p.id}:${key}`, label: spelled(m.label), detail: m.person.self ? "You" : p.name, keywords: `@${m.handle} people`, target: { kind: "person", project: p.id, person: key } });
      }
    }
    if (hasChannels(p.id)) {
      const now = Date.now();
      for (const c of channelsOf(p.id).channels) entries.push({ id: `chat:${p.id}:${c.id}`, label: channelTag(c.name), detail: c.at ? `${p.name} · ${shortDate(c.at, now)}` : p.name, keywords: `${c.name} chat channel`, target: { kind: "chat", project: p.id, channel: c.id } });
    }
    action("chat", "Open Chat", p.name, "discuss"); action("board", "Open Board", p.name, "tasks build");
    action("library", "Open Library", p.name, "files links recordings");
    if (catchUpShown(p)) action("catchup", "Open Catch up", p.name, "waiting on you decisions updates");
    if (featuresIn(p.id).memory) action("memory", "Open Memory", p.name);
    action("message", "Focus message box", p.name, "compose send chat");
    if (roleIn(p.id) === "host") {
      action("add-agent", "Add agents…", p.name);
      if (state.relayUp) action("invite", "Invite people…", p.name);
    }
  }
  if (state.role === "host") {
    for (const [section, keywords] of PALETTE_SETTINGS) if (!SOMETIMES[section]) entries.push(settingEntry(section, keywords));
    action("settings", "Open Settings"); action("add-project", "Add project…");
    action("record-short", "Record a short…", "Action", "video clip youtube shorts tiktok screen recording");
  }
  action("report", "Report a problem…", "Action", "help support");
  action("copy-logs", "Copy logs", "Action", "help support diagnostics troubleshoot clipboard");
  return entries;
}

/** What the app does before a result opens, however the palette was opened. */
let beforeAny: (() => void) | undefined;

/** Stable element outside the app's redraw root, so polling cannot replace the search field. */
export function openCommandPalette(beforeActivate = beforeAny, messagesOnly = false) {
  if (state.role === "fresh" || state.setup) return;
  if (palette) { closeCommandPalette(); return; }
  // A palette never stacks over another modal, where Escape could close both.
  if (appModals().length) return;
  const input = h("input", { role: "combobox", "aria-label": "Search commands", "aria-autocomplete": "list", "aria-expanded": "true", "aria-controls": "command-results", autocomplete: "off", spellcheck: "false", placeholder: "Search projects, people, agents, chats, tasks and messages…" });
  const list = h("div", { id: "command-results", class: "command-results", role: "listbox", "aria-label": "Destinations" });
  const status = h("p", { class: "command-status", role: "status" });
  if (messagesOnly) { input.setAttribute("aria-label", "Search chats"); input.placeholder = "Search all chats…"; }
  const close = button("esc", () => closeCommandPalette(), "command-close"); close.setAttribute("aria-label", "Close command palette");
  const filters = filterBar(() => current);
  const el = h("div", { class: "command-scrim" }, h("section", { class: "command-palette", role: "dialog", "aria-modal": "true", "aria-label": messagesOnly ? "Search chats" : "Command palette" },
    h("div", { class: "command-search" }, input, close), filters, list, status,
    h("footer", { class: "command-footer" }, h("span", {}, h("kbd", {}, "↑ ↓"), " navigate"), h("span", {}, h("kbd", {}, "↵"), " open"), h("span", {}, h("kbd", {}, "esc"), " close"), h("span", { class: "command-hint" }, "Narrow messages with ", h("code", {}, "is:thread"), " or ", h("code", {}, "with:@name")))));
  const current: Palette = { el, input, list, status, entries: messagesOnly ? [] : destinations(), results: [], selected: 0, explicitSelection: false, returnTo: document.activeElement instanceof HTMLElement ? document.activeElement : null, pending: new Set(messagesOnly ? [] : state.projects.map((p) => p.id)), failed: new Map(), beforeActivate, on: new Set(), filters, messagesOnly };
  palette = current;
  input.addEventListener("input", () => searchAgain(current));
  el.addEventListener("click", (e) => { if (e.target === el) closeCommandPalette(); });
  document.body.append(el);
  if (!messagesOnly) place(el);
  draw(current); input.focus();
  // Chat search uses only the messages already held by this window, not task or setting reads.
  if (messagesOnly) return;
  if (state.role === "host") for (const [section, keywords] of PALETTE_SETTINGS) {
    void SOMETIMES[section]?.().then((shown) => {
      if (!shown || palette !== current) return;
      current.entries.push(settingEntry(section, keywords)); draw(current);
    }).catch(() => {});
  }
  for (const p of state.projects) void call<Bead[]>("beads_list", { id: p.id }).then((tasks) => {
    if (palette !== current) return;
    current.entries.push(...tasks.map((task): PaletteEntry => ({ id: `task:${p.id}:${task.id}`, label: task.title, detail: `${beadLabel(task.id, task.issue_type === "epic")} · ${p.name} · ${task.status.replaceAll("_", " ")}`, keywords: `${task.id} ${task.assignee ?? ""}`, identifiers: [task.id, beadLabel(task.id, task.issue_type === "epic")], target: { kind: "task", project: p.id, task: task.id } })));
  }).catch(() => { if (palette === current) current.failed.set(p.id, p.name); }).finally(() => {
    if (palette !== current) return;
    current.pending.delete(p.id); draw(current);
  });
}

/** Draw a changed search from its best match. */
function searchAgain(current: Palette) {
  current.selected = 0; current.explicitSelection = false; draw(current, false);
}

/** The filters in force: the toggles pressed and the modifiers typed. */
function filtersOf(current: Palette): Filters {
  const typed = parseSearch(current.input.value);
  return { on: typed.thread ? new Set([...current.on, "thread"]) : current.on, with: typed.with };
}

/** The toggles that narrow messages, and Clear while any filter is on. The buttons stay across
 *  redraws, so the one the keyboard is on keeps the focus. */
function filterBar(palette: () => Palette): HTMLElement {
  const pills = TOGGLES.filter((t) => t.id !== "inbox" || state.role !== "guest").map((t) => {
    const b = button(t.label, () => {
      const current = palette();
      if (!filtersOf(current).on.has(t.id)) current.on.add(t.id);
      else {
        current.on.delete(t.id);
        if (t.id === "thread") current.input.value = withoutThread(current.input.value);
      }
      searchAgain(current);
    }, "command-filter");
    b.dataset.filter = t.id;
    b.title = t.title;
    return b;
  });
  const clear = button("Clear", () => {
    const current = palette();
    current.on.clear();
    current.input.value = parseSearch(current.input.value).words;
    // Clear goes away with the filters, so the keyboard goes back to the search.
    current.input.focus();
    searchAgain(current);
  }, "link command-filter-clear");
  clear.title = "Remove every filter and modifier";
  const bar = h("div", { class: "command-filters", role: "group", "aria-label": "Filter messages" }, ...pills, clear);
  // A press leaves the typing where it was.
  bar.addEventListener("mousedown", (e) => e.preventDefault());
  return bar;
}

function drawFilters(current: Palette, f: Filters) {
  for (const b of current.filters.querySelectorAll<HTMLElement>("[data-filter]")) b.setAttribute("aria-pressed", String(f.on.has(b.dataset.filter as Toggle)));
  current.filters.querySelector<HTMLElement>(".command-filter-clear")!.hidden = !isFiltering(f);
}

/** The least room to the right of the magnifier, in px, that the palette opens in. */
const BESIDE_MIN = 240;
/** Put the palette to the right of the sidebar's magnifier, its search box level with it. With too
 *  little room there it opens under the magnifier, and with none on screen, at the window's top. */
function place(el: HTMLElement) {
  const glass = document.querySelector<HTMLElement>(".command-launch")?.getBoundingClientRect();
  const shown = !!glass && glass.width > 0 && glass.right > 0 && glass.left < window.innerWidth;
  el.classList.toggle("beside", shown);
  if (!shown) return;
  const row = el.querySelector<HTMLElement>(".command-search")!.offsetHeight;
  const right = glass.right + 8;
  const fits = window.innerWidth - right - 12 >= BESIDE_MIN;
  el.style.setProperty("--at-left", `${fits ? right : 12}px`);
  el.style.setProperty("--at-top", `${fits ? Math.max(4, glass.top + (glass.height - row) / 2) : glass.bottom + 6}px`);
}

export function closeCommandPalette(restore = true) {
  const current = palette; if (!current) return;
  palette = null; current.el.remove();
  if (restore) {
    if (!current.returnTo || !focusAgain(current.returnTo)) document.querySelector<HTMLElement>(".command-launch")?.focus({ preventScroll: true });
  }
}

function draw(current: Palette, keepSelection = true) {
  const previousFirst = current.results[0]?.id;
  const previousSelected = current.selected;
  const selectedId = keepSelection && current.explicitSelection ? current.results[current.selected]?.id : undefined;
  const filters = filtersOf(current);
  const filtering = isFiltering(filters);
  const onlyMessages = current.messagesOnly || filtering;
  drawFilters(current, filters);
  // A filter is about messages, so only they are listed under one.
  const words = parseSearch(current.input.value).words;
  const ranked = onlyMessages ? [] : byKind(paletteMatches(current.entries, words));
  const messages = messageResults(words, filtering ? filters : undefined);
  const overflow = new Set(messages.length ? ranked.filter((e) => e.target.kind === "task").slice(TASK_PREVIEW).map((e) => e.id) : []);
  current.results = [...ranked.filter((e) => !overflow.has(e.id)), ...messages, ...ranked.filter((e) => overflow.has(e.id)), ...(onlyMessages ? [] : inboxResult(words))];
  const selected = current.results.findIndex((e) => e.id === selectedId);
  current.selected = Math.max(0, selected);
  if (selected < 0) current.explicitSelection = false;
  current.list.replaceChildren();
  let group = "";
  let container = current.list;
  for (const [index, entry] of current.results.entries()) {
    const kind = entry.target.kind;
    const heading = overflow.has(entry.id) ? "More tasks" : headings[kind];
    if (heading !== group) { container = h("div", { class: "command-group", role: "group", "aria-label": heading }, h("h2", { role: "presentation" }, heading)); current.list.append(container); group = heading; }
    const label = h("span", { class: "command-option-label" }, entry.label);
    if (kind === "message") {
      const cut = snippet(found.get(entry.id) ?? "", words);
      label.append(h("span", { class: "command-snippet" }, cut.before, cut.match ? h("mark", {}, cut.match) : null, cut.after));
    }
    const row = button([icon(icons[kind], 15), h("span", { class: "command-option-text" }, label, h("span", { class: "command-option-detail" }, entry.detail))], () => activate(entry), "command-option");
    // A name cut short on its one line is read in full on hover.
    row.title = entry.detail ? `${entry.label}\n${entry.detail}` : entry.label;
    row.id = `command-result-${index}`; row.setAttribute("role", "option"); row.setAttribute("tabindex", "-1"); row.setAttribute("aria-selected", String(index === current.selected));
    row.addEventListener("pointermove", () => { current.selected = index; current.explicitSelection = true; highlight(current); });
    container.append(row);
  }
  highlight(current);
  // A chosen result that kept its place leaves the list where the person scrolled it.
  if (!keepSelection || (selectedId !== undefined ? selected !== previousSelected : current.results[0]?.id !== previousFirst)) {
    if (current.selected === 0) current.list.scrollTop = 0;
    else current.list.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }
  if (current.messagesOnly && !filtering && words.length < 2) current.status.textContent = words ? "Keep typing to search chats." : "Type to search chats.";
  else if (onlyMessages) current.status.textContent = !messages.length ? "No matching messages." : messages.length === MESSAGE_LIMIT ? `Showing the newest ${MESSAGE_LIMIT} matches.` : "";
  else current.status.textContent = [!current.results.some((e) => e.target.kind !== "inbox") ? "No matching destinations." : "", current.pending.size ? "Loading tasks…" : "", current.failed.size ? `Tasks unavailable in ${[...current.failed.values()].join(", ")}.` : ""].filter(Boolean).join(" ");
  current.status.hidden = !current.status.textContent;
}
/** A search typed here, run over everything in the Inbox: a guest's Mac has no Inbox. Last, so Enter
 *  still opens the best match and ↑ from the top reaches it. */
function inboxResult(query: string): PaletteEntry[] {
  const q = query.trim();
  if (!q || state.role === "guest") return [];
  return [{ id: "inbox", label: `Search the Inbox for “${q}”`, detail: "Show all that match", target: { kind: "inbox", query: q } }];
}
/** Chat messages matching `query` in the threads this window holds: a guest's are its own rooms'. */
function messageResults(query: string, filters?: Filters): PaletteEntry[] {
  found.clear();
  return messageMatches(state.projects, chat.threads, query, MESSAGE_LIMIT, filters && messageFilter(filters)).map((m) => {
    const id = `message:${m.project}:${m.key}`;
    found.set(id, m.text);
    const p = state.projects.find((x) => x.id === m.project);
    return { id, label: m.who, detail: p?.name ?? "", target: { kind: "message", project: m.project, key: m.key } };
  });
}
/** `filters` as they apply in each project, to the person at this Mac. */
function messageFilter(filters: Filters): MessageFilter {
  const inbox = filters.on.has("inbox") && state.role !== "guest" ? currentInbox() : null;
  const listed = inbox ? [...inbox.answer, ...inbox.mentions, ...inbox.replies] : [];
  return (all) => keeps(filters, all.map((searched) => {
    const { project } = searched;
    const p = state.projects.find((x) => x.id === project)!;
    const viewer = viewerIn(project);
    const people = filters.with.length ? knownMentions(p).filter(isPersonMention) : [];
    const own = filters.with.length ? selfHandles(p) : [];
    const names = (a: Author) => isMine({ author: a } as Turn, viewer) ? own : people.filter((m) => !m.person.self && !!a.id && m.person.id === a.id).map((m) => m.handle);
    return { ...searched, v: { viewer, handles: filters.on.has("me") ? ownHandles(p) : [], names, agents: agents.aliases[project] ?? {}, view: channelsOf(project), inbox: listed.filter((i) => i.project === project) } };
  }));
}
function highlight(current: Palette) {
  const rows = current.list.querySelectorAll<HTMLElement>(".command-option");
  rows.forEach((row, index) => row.setAttribute("aria-selected", String(index === current.selected)));
  pointTo(current.input, rows[current.selected]);
}
function activate(entry: PaletteEntry) {
  const returnTo = palette?.returnTo ?? null;
  palette?.beforeActivate?.();
  const t = entry.target;
  // A dialog opened from here gives focus back, when it closes, to where the palette would have.
  closeCommandPalette(t.kind === "action" && (t.action === "add-agent" || t.action === "invite" || t.action === "report" || t.action === "record-short"));
  if (t.kind === "project") { select(t.project); setView("chat"); }
  else if (t.kind === "task") openProjectTask(t.project, t.task, returnTo);
  else if (t.kind === "agent-log") { select(t.project); setMode({ kind: "view" }); openAgentChatLog(t.project); }
  else if (t.kind === "agent") { const p = state.projects.find((p) => p.id === t.project); if (p) { select(p.id); setView("chat"); openLive(p, t.agent); } }
  else if (t.kind === "person") openPerson(t.project, t.person);
  else if (t.kind === "chat") { select(t.project); setMode({ kind: "view" }); setView("chat"); showChannel(t.project, t.channel); }
  else if (t.kind === "setting") { setMode({ kind: "settings" }); focusSettingsSection(t.section); }
  else if (t.kind === "message") { select(t.project); setMode({ kind: "view" }); showInChat(t.project, t.key); }
  else if (t.kind === "inbox") searchInbox(t.query);
  else {
    const p = selectedProject();
    if (["chat", "board", "library", "memory"].includes(t.action)) { setMode({ kind: "view" }); setView(t.action as "chat" | "board" | "library" | "memory"); if (p && t.action === "chat") keepInlineSketch(p.id); }
    else if (t.action === "catchup") openCatchUp();
    else if (t.action === "settings") setMode({ kind: "settings" });
    else if (t.action === "add-project") setMode({ kind: "add" });
    else if (t.action === "report") openReport();
    else if (t.action === "copy-logs") openCopyLogs();
    else if (t.action === "record-short") openShortClip();
    else if (p && ["add-agent", "invite"].includes(t.action)) { setMode({ kind: "view" }); openDialog(t.action === "invite" ? "invite" : "bots", p.id); }
    else if (p && t.action === "message") { setMode({ kind: "view" }); setView("chat"); document.querySelector<HTMLElement>(".composer-wrap .vc-text")?.focus(); }
  }
}

export function installCommandPalette(beforeActivate?: () => void) {
  beforeAny = beforeActivate;
  // On the next frame, once the sidebar has taken its new width.
  window.addEventListener("resize", () => requestAnimationFrame(() => { if (palette && !palette.messagesOnly) place(palette.el); }));
  // On the window from the start: a sketch's search, once open, takes Escape there before the document hears it.
  window.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") { e.preventDefault(); e.stopImmediatePropagation(); openCommandPalette(beforeActivate); return; }
    const current = palette; if (!current) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); closeCommandPalette(); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault(); e.stopImmediatePropagation();
      // Enter opens the result the arrows reach, not the filter they were pressed on.
      if (current.filters.contains(document.activeElement)) current.input.focus();
      const n = current.results.length; if (n) { current.selected = (current.selected + (e.key === "ArrowDown" ? 1 : n - 1)) % n; current.explicitSelection = true; }
      highlight(current); current.list.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && e.target === current.input) { e.preventDefault(); e.stopImmediatePropagation(); const entry = current.results[current.selected]; if (entry) activate(entry); }
    else if (e.key === "Tab") {
      e.preventDefault(); e.stopImmediatePropagation();
      const stops = [current.input, ...current.filters.querySelectorAll<HTMLElement>("button:not([hidden])"), current.el.querySelector<HTMLElement>(".command-close")!];
      const at = stops.indexOf(document.activeElement as HTMLElement);
      stops[at < 0 ? 0 : (at + (e.shiftKey ? stops.length - 1 : 1)) % stops.length].focus();
    }
  }, true);
}
/** A magnifier with its ⌘K hint, beside the logo. */
export function commandPaletteButton(beforeActivate?: () => void) {
  const b = button([icon(Search), h("kbd", { "aria-hidden": "true" }, "⌘K")], () => openCommandPalette(beforeActivate), "command-launch");
  b.setAttribute("aria-label", "Search");
  const one = oneKeyOn() ? shortcut("find")?.key : undefined;
  b.setAttribute("aria-keyshortcuts", one ? `${one} Meta+K` : "Meta+K");
  b.title = one ? `Search (${one} or ⌘K)` : "Search (⌘K)";
  // In a narrow guest window it sits in the Projects drawer, which can close while a dialog it led to is up.
  return focusKeyed(b, "side-search", "guest-projects");
}

/** Discuss's visible search entry opens the existing message search, with its filters and jumps. */
export function chatSearchButton() {
  const b = button([icon(Search, 14), h("span", {}, "Search chats…")], () => {
    b.focus({ preventScroll: true });
    openCommandPalette(undefined, true);
  }, "chat-search");
  b.setAttribute("aria-label", "Search chats");
  b.setAttribute("aria-haspopup", "dialog");
  b.title = "Search messages across all chats";
  return focusKeyed(b, "chat-search", "side-search", "guest-projects");
}

/** Join the Chat bar's final controls, keeping the same entry while its main is reused. */
export function withChatSearch(main: HTMLElement): HTMLElement {
  if (browserGuest || !main.classList.contains("chat")) return main;
  const bar = main.querySelector<HTMLElement>(":scope > .build-bar");
  if (bar && !bar.querySelector(".chat-search")) bar.querySelector(".discuss-views")?.after(chatSearchButton());
  return main;
}
