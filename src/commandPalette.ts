import { catchUpShown, openCatchUp } from "./components/catchUpView";
import "./commandPalette.css";
import { call, select, selectedProject, setMode, setView, state } from "./app";
import { agents } from "./agents";
import { CONNECT_SUBSCRIPTION } from "./addAgent";
import { oneKeyOn } from "./oneKey";
import { shortcut } from "./shortcutsLogic";
import { agentName, stateWord } from "./agentLogic";
import { beadLabel, type Bead } from "./boardLogic";
import { button, focusKeyed, h } from "./dom";
import { Bot, CornerDownRight, Folder, Hash, Inbox, MessageSquare, MessagesSquare, Search, Settings, SquareCheck, User } from "lucide";
import type { Icon } from "./components/icons";
import { icon } from "./components/icons";
import { byKind, messageMatches, PALETTE_SETTINGS, paletteMatches, snippet, type PaletteEntry } from "./commandPaletteLogic";
import { chat } from "./chat";
import { knownMentions, showInChat } from "./components/chatView";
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
import { hasAgentTalk, searchInbox, unreadCount } from "./components/inboxView";
import { openReport } from "./components/reportProblem";
import { openShortClip } from "./components/shortClip";
import { openCopyLogs } from "./components/copyLogs";
import { focusSettingsSection } from "./settings";
import { featuresIn, roleIn } from "./role";
import { spelled } from "./spelledName";

interface Palette {
  el: HTMLElement; input: HTMLInputElement; list: HTMLElement; status: HTMLElement;
  entries: PaletteEntry[]; results: PaletteEntry[]; selected: number; explicitSelection: boolean; returnTo: HTMLElement | null;
  pending: Set<string>; failed: Map<string, string>;
  beforeActivate?: () => void;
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
      action("add-agent", `${CONNECT_SUBSCRIPTION}…`, p.name, "add agents");
      if (state.relayUp) action("invite", "Invite people…", p.name);
    }
  }
  if (state.role === "host") {
    for (const [section, keywords] of PALETTE_SETTINGS) entries.push({ id: `setting:${section}`, label: section, detail: "Setting", keywords, target: { kind: "setting", section } });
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
export function openCommandPalette(beforeActivate = beforeAny) {
  if (state.role === "fresh" || state.setup) return;
  if (palette) { closeCommandPalette(); return; }
  // A palette never stacks over another modal, where Escape could close both.
  if (document.querySelector('[aria-modal="true"]')) return;
  const input = h("input", { role: "combobox", "aria-label": "Search commands", "aria-autocomplete": "list", "aria-expanded": "true", "aria-controls": "command-results", autocomplete: "off", spellcheck: "false", placeholder: "Search projects, people, agents, chats, tasks and messages…" });
  const list = h("div", { id: "command-results", class: "command-results", role: "listbox", "aria-label": "Destinations" });
  const status = h("p", { class: "command-status", role: "status" });
  const close = button("esc", () => closeCommandPalette(), "command-close"); close.setAttribute("aria-label", "Close command palette");
  const el = h("div", { class: "command-scrim" }, h("section", { class: "command-palette", role: "dialog", "aria-modal": "true", "aria-label": "Command palette" },
    h("div", { class: "command-search" }, input, close), list, status,
    h("footer", { class: "command-footer" }, h("span", {}, h("kbd", {}, "↑ ↓"), " navigate"), h("span", {}, h("kbd", {}, "↵"), " open"), h("span", {}, h("kbd", {}, "esc"), " close"))));
  const current: Palette = { el, input, list, status, entries: destinations(), results: [], selected: 0, explicitSelection: false, returnTo: document.activeElement instanceof HTMLElement ? document.activeElement : null, pending: new Set(state.projects.map((p) => p.id)), failed: new Map(), beforeActivate };
  palette = current;
  input.addEventListener("input", () => { current.selected = 0; current.explicitSelection = false; draw(current, false); });
  el.addEventListener("click", (e) => { if (e.target === el) closeCommandPalette(); });
  document.body.append(el); place(el); draw(current); input.focus();
  if (state.role === "host") {
    const setting = (section: string, keywords: string) => {
      if (palette !== current) return;
      current.entries.push({ id: `setting:${section}`, label: section, detail: "Setting", keywords, target: { kind: "setting", section } });
      draw(current);
    };
    void call<{ bots?: { aliases?: Record<string, unknown> } }>("get_settings", {}).then((data) => {
      if (Object.keys(data?.bots?.aliases ?? {}).length) setting("Try a bot", "plow send test message");
    }).catch(() => {});
    void call<{ available: boolean }>("voice_status", {}).then(async (status) => {
      if (!status || palette !== current) return;
      await call("voice_voiceprint", {});
      setting("Your voice", "voiceprint speaker record sample");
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
    const target = current.returnTo?.isConnected ? current.returnTo : document.querySelector<HTMLElement>(".command-launch");
    target?.focus({ preventScroll: true });
  }
}

function draw(current: Palette, keepSelection = true) {
  const previousFirst = current.results[0]?.id;
  const previousSelected = current.selected;
  const selectedId = keepSelection && current.explicitSelection ? current.results[current.selected]?.id : undefined;
  const ranked = byKind(paletteMatches(current.entries, current.input.value));
  const messages = messageResults(current.input.value);
  const overflow = new Set(messages.length ? ranked.filter((e) => e.target.kind === "task").slice(TASK_PREVIEW).map((e) => e.id) : []);
  current.results = [...ranked.filter((e) => !overflow.has(e.id)), ...messages, ...ranked.filter((e) => overflow.has(e.id)), ...inboxResult(current.input.value)];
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
      const cut = snippet(found.get(entry.id) ?? "", current.input.value);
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
  current.status.textContent = [!current.results.some((e) => e.target.kind !== "inbox") ? "No matching destinations." : "", current.pending.size ? "Loading tasks…" : "", current.failed.size ? `Tasks unavailable in ${[...current.failed.values()].join(", ")}.` : ""].filter(Boolean).join(" ");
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
function messageResults(query: string): PaletteEntry[] {
  found.clear();
  return messageMatches(state.projects, chat.threads, query).map((m) => {
    const id = `message:${m.project}:${m.key}`;
    found.set(id, m.text);
    const p = state.projects.find((x) => x.id === m.project);
    return { id, label: m.who, detail: p?.name ?? "", target: { kind: "message", project: m.project, key: m.key } };
  });
}
function highlight(current: Palette) {
  const rows = current.list.querySelectorAll<HTMLElement>(".command-option");
  rows.forEach((row, index) => row.setAttribute("aria-selected", String(index === current.selected)));
  const active = rows[current.selected];
  if (active) current.input.setAttribute("aria-activedescendant", active.id);
  else current.input.removeAttribute("aria-activedescendant");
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
  window.addEventListener("resize", () => requestAnimationFrame(() => { if (palette) place(palette.el); }));
  // On the window from the start: a sketch's search, once open, takes Escape there before the document hears it.
  window.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") { e.preventDefault(); e.stopImmediatePropagation(); openCommandPalette(beforeActivate); return; }
    const current = palette; if (!current) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); closeCommandPalette(); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault(); e.stopImmediatePropagation();
      const n = current.results.length; if (n) { current.selected = (current.selected + (e.key === "ArrowDown" ? 1 : n - 1)) % n; current.explicitSelection = true; }
      highlight(current); current.list.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && e.target === current.input) { e.preventDefault(); e.stopImmediatePropagation(); const entry = current.results[current.selected]; if (entry) activate(entry); }
    else if (e.key === "Tab") {
      e.preventDefault(); e.stopImmediatePropagation();
      const close = current.el.querySelector<HTMLButtonElement>(".command-close")!;
      (document.activeElement === current.input ? close : current.input).focus();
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
