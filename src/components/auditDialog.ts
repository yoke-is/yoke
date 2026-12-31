// The Audit log dialog: everything that happened in a project, newest first, with who acted,
// whose agent it was, the approval in force and the message it is about. Host only; it changes
// nothing in the project.
import { MessagesSquare } from "lucide";
import { agentName } from "../agentLogic";
import { agents } from "../agents";
import { call, showNotice, state } from "../app";
import { auditMarkdown, auditRows, brokenText, peopleIn, sharedEntry, shareableLog, sharedLog, WHOLE_LOG, type AuditLog, type AuditRow, type HostAuditLog, type Run } from "../auditLogic";
import { channelOf, channelTag, readChannels, type ChannelsView } from "../channelsLogic";
import { button, h } from "../dom";
import { withoutTicket } from "../help";
import { HOST_ONLY, withoutImessageMark } from "../imessageLogic";
import type { AgentState, Project, UiError } from "../logic";
import { stripMarkers } from "../thread";
import { openAgentChatLog } from "./agentChatLogPanel";
import { agentPanelFor, openAgentPanel } from "./agentPanel";
import { agentPill, agentReferences, repaintAgentPills } from "./agentReference";
import { arciPill } from "./arciPill";
import { showChannel } from "./channelsPanel";
import { showInChat } from "./chatView";
import { icon } from "./icons";
import { markdown } from "./markdownView";
import { messagePill } from "./messageReference";
import { canShareSecretItem, secretLinkButton } from "./secretLinkButton";

const message = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as UiError).message) : String(e));
/** Rows drawn at a time: a busy project's log runs to many thousands. */
const PAGE = 100;

/** Brings the open log's agent pills up to date; the dialog keeps its rows between draws. */
let refresh = () => {};
export const refreshAudit = () => refresh();

interface Read {
  log: AuditLog;
  rows: AuditRow[];
  /** What a link may hold of them; null when Yoke can't tell. */
  shareable: { log: AuditLog; rows: AuditRow[] } | null;
  channels: ChannelsView | null;
  at: number;
}

/** `close` closes the dialog: what a pill opens is behind it. */
export function auditForm(p: Project, close: () => void): HTMLElement {
  const root = h("div", { class: "audit-log" }, h("p", { class: "help" }, "Loading…"));
  // The channels are read with the log: until the chat has loaded its own copy, that one says every
  // message is in General. When they can't be read, no entry names one.
  const names: Named[] = [];
  refresh = () => {
    const mine = rosterOf(p.id);
    const others = new Set(state.projects.filter((x) => x.id !== p.id).flatMap((x) => rosterOf(x.id).flatMap((a) => namesOf(x, a))));
    for (const n of names) drawNames(p, n, mine, others, close);
  };
  const read = async (): Promise<Read> => {
    const at = Date.now();
    const [log, channels] = await Promise.all([
      call<HostAuditLog>("audit_log", { id: p.id }),
      call<unknown>("channels_list", { id: p.id }).then(readChannels, () => null),
    ]);
    const rows = (of: AuditLog) => auditRows(of, (id) => state.projects.find((x) => x.id === id)?.name);
    const open = shareableLog(log);
    return { log, channels, at, rows: rows(log), shareable: open && { log: open, rows: rows(open) } };
  };
  void (async () => {
    let now: Read;
    try {
      now = await read();
    } catch (e) {
      root.replaceChildren(h("p", { class: "help", role: "alert" }, `Couldn't read the audit log: ${message(e)}`));
      return;
    }
    const { log, rows } = now;
    const broken = brokenText(log);
    const list = h("ol", { class: "audit-rows" });
    const older = button("", () => more(), "btn audit-older");
    const more = () => {
      const from = list.childElementCount;
      list.append(...rows.slice(from, from + PAGE).map((r) => row(p, r, now, names, close)));
      refresh();
      const left = rows.length - list.childElementCount;
      older.textContent = `Show older entries (${left.toLocaleString()} more)`;
      older.hidden = left === 0;
    };
    more();
    root.replaceChildren(
      ...(broken ? [h("p", { class: "error", role: "alert" }, broken)] : []),
      ...(!now.shareable && canShareSecretItem(p.id) ? [h("p", { class: "help", role: "status" }, "Yoke couldn't read this chat, so it can't make secret links to the log. Close it and open it again to retry.")] : []),
      ...(rows.length
        ? [download(p, read, now), list, older]
        : [h("p", { class: "help" }, "Nothing has happened in this project yet.")]),
    );
  })();
  return root;
}

/** Saves the log as it is when pressed, and says where, or why it couldn't. */
function download(p: Project, read: () => Promise<Read>, shown: Read): HTMLElement {
  const said = h("span", { class: "help", role: "status" });
  const press = button("Download", async () => {
    press.disabled = true;
    said.textContent = "";
    try {
      const { log, rows, channels } = await read();
      const text = auditMarkdown(p.name, log, rows, (r) => channel(r, channels)?.tag ?? "", Date.now());
      said.textContent = `Saved in Downloads as ${await call<string>("audit_download", { name: `Audit log for ${p.name}`, text })}`;
    } catch (e) {
      said.textContent = `Couldn't save it: ${message(e)}`;
    } finally {
      press.disabled = false;
    }
  }, "btn audit-download");
  const { shareable } = shown;
  const link = !shareable?.rows.length ? null : secretLinkButton(p.id, () => ({
    kind: "audit", id: WHOLE_LOG, title: `Audit log for ${p.name}`,
    text: sharedLog(shareable.log, shareable.rows, (r) => openChannel(r, shown.channels), shown.at),
  }), "btn secret-link-button audit-share");
  link?.append("Secret link");
  return h("div", { class: "audit-tools" }, press, link, said);
}

/** The channel an entry's message is in; null for what agents write each other, which is in none. */
function channel(r: AuditRow, view: ChannelsView | null): { id: string; tag: string } | null {
  if (!r.message || r.message.agents || !view) return null;
  const id = channelOf(r.message, view);
  return { id, tag: channelTag(view.channels.find((c) => c.id === id)?.name ?? "General") };
}

/** The channel a link may say an entry's message is in: "" for a private one, which a link names to
 *  no one, since its readers may not be in it. */
function openChannel(r: AuditRow, view: ChannelsView | null): string {
  const at = channel(r, view);
  return at && !view?.channels.find((c) => c.id === at.id)?.people ? at.tag : "";
}

function row(p: Project, r: AuditRow, shown: Read, names: Named[], close: () => void): HTMLElement {
  const named = (runs: Run[]) => runs.map(({ text, agents, letter }) => {
    if (letter) return arciPill(letter);
    if (!agents || r.elsewhere) return text;
    const el = h("span", {}, text);
    names.push({ el, text, unsure: r.unsure, roster: "" });
    return el;
  });
  const at = channel(r, shown.channels);
  const about = r.message;
  const { shareable } = shown;
  const entry = shareable?.log.entries.find((e) => e.id === r.id);
  const links = [
    at ? Object.assign(button(at.tag, () => { close(); showChannel(p.id, at.id); }, "mention channel-mention"), { title: "Show this channel" }) : null,
    !about ? null
      : about.agents ? Object.assign(button([icon(MessagesSquare, 12), "Agent chat"], () => { close(); openAgentChatLog(p.id); }, "chip msg-pill"), { title: "Open the log of what agents wrote to each other" })
      : messagePill(about.id, (key) => { close(); showInChat(p.id, key, () => showNotice("That message isn't in this chat.")); }),
    r.words ? show(p, r) : null,
    entry && shareable ? secretLinkButton(p.id, () => (
      { kind: "audit", id: r.id, ...sharedEntry(shareable.log, r, (x) => openChannel(x, shown.channels)), people: peopleIn(entry) }
    ), "secret-link-button audit-link") : null,
  ].filter((x) => x !== null);
  return h(
    "li",
    { class: "audit-row" },
    h("div", { class: "audit-head" }, h("time", { datetime: new Date(r.at).toISOString() }, new Date(r.at).toLocaleString()), h("span", { class: "audit-action" }, ...named(r.actionRuns), r.place)),
    r.who ? h("div", { class: "audit-who" }, ...named(r.whoRuns)) : null,
    r.terms ? h("div", { class: "audit-terms" }, r.terms) : null,
    links.length ? h("div", { class: "audit-links" }, ...links) : null,
  );
}

/** Words in the log that may name agents. `unsure`: the entry keeps only the names, and
 *  one may be another project's. `roster`: the agents `el` was last drawn with. */
interface Named { el: HTMLElement; text: string; unsure: boolean; roster: string }

const rosterOf = (project: string): AgentState[] => {
  const status = state.status.get(project);
  return status && typeof status === "object" && "agents" in status ? status.agents : [];
};

/** What entries call an agent: its kitchen name, the name Yoke shows, and a lead "Concierge". */
const namesOf = (p: Project, a: AgentState) => [a.name, agentName(p, a, agents.aliases[p.id]), ...(a.role === "sous" ? ["Concierge"] : [])];

/** Draws `n` with the project's agents as pills in their colours now. Its pills are kept while the
 *  same agents are there, so one the person is on isn't taken from under them. */
function drawNames(p: Project, n: Named, mine: AgentState[], others: Set<string>, close: () => void) {
  // A name another project's agent has too can't say whose it is.
  const roster = n.unsure ? mine.filter((a) => !namesOf(p, a).some((name) => others.has(name) && n.text.includes(name))) : mine;
  const key = JSON.stringify(roster.map((a) => namesOf(p, a)));
  if (key === n.roster) return repaintAgentPills(p, [n.el], roster);
  if (n.el.contains(document.activeElement)) return repaintAgentPills(p, [n.el], mine);
  n.roster = key;
  n.el.replaceChildren(...withAgents(p, n.text, roster, close));
}

/** `text` with the project's agents as pills, its Concierge by that word too: entries call it so. */
function withAgents(p: Project, text: string, roster: AgentState[], close: () => void): (Node | string)[] {
  const open = (project: Project, cook: string) => {
    close();
    // Pressing the pill of the agent whose panel is open would close it.
    const panel = agentPanelFor(state.selected ?? project.id);
    if (panel?.project !== project.id || panel.cook !== cook) openAgentPanel(project, cook);
  };
  const lead = roster.find((a) => a.role === "sous");
  const parts = lead ? text.split(/(?<![\p{L}\p{N}])(Concierge)(?![\p{L}\p{N}])/u) : [text];
  return parts.flatMap((t) => (lead && t === "Concierge" ? [agentPill(p, lead, t, open)] : t ? agentReferences(p, t, roster, agents.aliases[p.id], open) : []));
}

/** Show, which opens the entry's message under it, and Hide, which closes it again. */
function show(p: Project, r: AuditRow): HTMLElement {
  const press = button("Show", async () => {
    const row = press.closest(".audit-row");
    const open = row?.querySelector(".audit-message");
    if (open) {
      open.remove();
      set(false);
      return;
    }
    press.disabled = true;
    let body: (Node | string)[];
    let hostOnly = false;
    try {
      const words = await call<{ text: { words: string; host_only: boolean } } | "deleted" | "missing">("audit_message", { id: p.id, entry: r.id });
      if (typeof words === "object") hostOnly = words.text.host_only;
      body = words === "deleted" ? ["This message was deleted."]
        : words === "missing" ? ["This message isn't in the project's chat."]
        : markdown(r.byAgent ? withoutTicket(stripMarkers(words.text.words)) : withoutImessageMark(words.text.words), undefined, undefined, `audit:${r.id}`, undefined, p.id, undefined, r.byAgent);
    } catch (e) {
      body = [`Couldn't read this message: ${message(e)}`];
    }
    press.disabled = false;
    row?.append(h("div", { class: "audit-message", role: "region", "aria-label": "Message", ...(hostOnly ? { [HOST_ONLY]: "" } : {}) }, ...body));
    set(true);
    press.focus();
  }, "link audit-show");
  const set = (open: boolean) => {
    press.textContent = open ? "Hide" : "Show";
    press.setAttribute("aria-expanded", String(open));
  };
  set(false);
  return press;
}
