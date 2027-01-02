// The @ menu over a message box: the project's people, agents, chats, epics, tasks, Library,
// memories and other projects, narrowed by what is typed. The chat's box and a card's both use it.

import { beadLabel } from "../boardLogic";
import { call, state } from "../app";
import { botSuggestions } from "../bots";
import { chat, notedBeads, projectCooks } from "../chat";
import { h } from "../dom";
import { isRemoteAgent, type Project } from "../logic";
import { completions, cookMentionables, mentionables, mentionAt, mentionKey, recipientMentions } from "../thread";
import { DRAFT_REPLACED } from "../voice/draftReplaced";
import type { TextBox } from "../voice/textBox";
import { pointBoxTo } from "./activeOption";
import { icon, MemoryIcon, type Icon } from "./icons";
import { Bot, Folder, Hash, Layers, Library, SquareCheck, User } from "lucide";
import { knownMentions } from "./chatView";
import { isPersonMention } from "../peopleMentionLogic";
import { isGroupMention, offeredGroups } from "../groupMentionLogic";
import { libraryRef } from "../libraryRefLogic";
import { kindWord, type LibraryItem } from "../libraryLogic";
import { channelsOf, limitedChannel } from "./channelsPanel";
import { isOwnerAgentMention, whoseAgent } from "../ownerAgentsLogic";
import { channelTag, readChannels, type Channel } from "../channelsLogic";
import { memoryId } from "../memoryIdLogic";
import type { SavedMemory } from "../memoryLogic";
import { matchesWords, menuGroups, menuRows, shortDate, stepRow, type MentionItem, type MentionKind, type MenuRow } from "../mentionMenuLogic";
import { isGuestIn, joinedIn, ownProjects } from "../role";
import { browserGuest } from "../platform";
import { signedInPerson } from "../signin";
import { spelled } from "../spelledName";
import { supportChoices, supportMentionAction, supportTeamNow, type SupportMember } from "../supportTeam";

export type Choice = MentionItem;

const KIND_ICONS: Record<MentionKind, Icon> = {
  people: User,
  agents: Bot,
  chats: Hash,
  epics: Layers,
  tasks: SquareCheck,
  library: Library,
  memories: MemoryIcon,
  projects: Folder,
};

/** What the @ menu reads with a command, per project: kept between keystrokes and read again when
 *  older than `MENU_DATA_MS`. */
interface MenuData {
  at: number;
  chats: Channel[];
  library: LibraryItem[];
  memories: SavedMemory[];
  /** Yoke's customer success group, offered in every project of the host's. */
  support: SupportMember[];
}
const MENU_DATA_MS = 10_000;
const menuData = new Map<string, MenuData>();
const menuReads = new Set<string>();

/** `p`'s chats, Library and memories as last read, starting a new read when they are stale. A
 *  read that fails leaves that kind empty, so its group stays hidden. */
function menuDataFor(p: Project, then: () => void): MenuData {
  const had = menuData.get(p.id);
  if ((!had || Date.now() - had.at > MENU_DATA_MS) && !menuReads.has(p.id)) {
    menuReads.add(p.id);
    const quiet = <T,>(cmd: string, fallback: T) => call<T>(cmd, { id: p.id }).catch(() => fallback);
    void Promise.all([
      // channels_list is the host's.
      isGuestIn(p.id) ? Promise.resolve<unknown>(null) : quiet<unknown>("channels_list", null),
      quiet<LibraryItem[]>("library_list", []),
      isGuestIn(p.id) ? Promise.resolve([] as SavedMemory[]) : quiet<SavedMemory[]>("memories_list", []),
    ]).then(([channels, library, memories]) => {
      menuData.set(p.id, {
        at: Date.now(),
        chats: readChannels(channels)?.channels ?? [],
        library: Array.isArray(library) ? library : [],
        memories: Array.isArray(memories) ? memories : [],
        support: [],
      });
    }).finally(() => {
      menuReads.delete(p.id);
      then();
    });
  }
  const data = had ?? { at: 0, chats: [], library: [], memories: [], support: [] };
  // The group is the signed-in person's to reach, whatever project they are in; read only while a
  // pick would open something.
  const support = !browserGuest && supportMentionAction() ? supportTeamNow(signedInPerson()?.user_id ?? null, then) : [];
  // An invited person's channels need no reading: the ones shared with them now.
  return isGuestIn(p.id) ? { ...data, support, chats: channelsOf(p.id).channels } : { ...data, support };
}

/** A memory's row name: its first words, on one line. */
function memoryName(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 48 ? `${line.slice(0, 47).trimEnd()}…` : line;
}

/** Everything the @ menu offers for `query`, by kind. Guests can pick a cook at the start of their
 *  message. The host can add recipients anywhere. */
function choicesFor(p: Project, query: string, leading: boolean, data: MenuData): Partial<Record<MentionKind, Choice[]>> {
  const q = query.toLowerCase();
  const pid = p.id;
  const titles = new Map(notedBeads(pid).map((b) => [b.id, b.title]));
  const beads: Choice[] = [...(chat.beadIds.get(pid) ?? [])]
    .map((id) => {
      const epic = chat.beadMarks.get(pid)?.get(id)?.epic;
      const kind = epic === undefined ? "Bead" : epic ? "Epic" : "Task";
      const title = titles.get(id);
      return { kind: epic ? "epics" as const : "tasks" as const, insert: "", bead: id, name: `@${beadLabel(id, epic)}`, detail: title ? `${kind} · ${title}` : kind };
    })
    .filter((c) => c.bead.toLowerCase().startsWith(q) || c.bead.slice(c.bead.lastIndexOf("-") + 1).toLowerCase().startsWith(q) || c.name.slice(1).toLowerCase().startsWith(q) || (!!q && matchesWords(q, titles.get(c.bead) ?? "")));
  // The full id tells apart only tasks whose display ids collide; otherwise it's noise.
  for (const c of beads) if (beads.some((o) => o !== c && o.name === c.name)) c.detail += ` · ${c.bead}`;
  const epics = beads.filter((c) => c.kind === "epics");
  const tasks = beads.filter((c) => c.kind === "tasks");
  const now = Date.now();
  const chats: Choice[] = data.chats
    .filter((c) => matchesWords(query, c.name))
    .map((c) => {
      // One word, so the name reads as one reference where it has spaces.
      const tag = channelTag(c.name);
      return { kind: "chats" as const, insert: `${tag} `, name: tag, detail: c.at ? `Chat · ${shortDate(c.at, now)}` : "Chat" };
    });
  const library: Choice[] = [...data.library]
    .sort((a, b) => b.added_at - a.added_at)
    .filter((i) => matchesWords(query, i.title, libraryRef(i.id)))
    .map((i) => ({ kind: "library", insert: `${libraryRef(i.id)} `, name: i.title, detail: `${kindWord(i)} · ${shortDate(i.added_at, now)}` }));
  const memories: Choice[] = data.memories.flatMap((m) => {
    const id = memoryId({ project: pid, source: "saved", storageId: m.key });
    if (!matchesWords(query, m.text, id)) return [];
    return [{ kind: "memories" as const, insert: `${id} `, name: memoryName(m.text), detail: m.said ? shortDate(m.said.at, now) : "" }];
  });
  const guest = isGuestIn(p.id);
  const knownCooks = guest
    ? (leading ? cookMentionables(p.id, projectCooks(p)) : [])
    : recipientMentions(p, ownProjects(), projectCooks).filter((m) => m.cook);
  const cooks: Choice[] = completions(query, knownCooks).map((c) => {
    const here = c.project === p.id;
    const place = state.projects.find((x) => x.id === c.project)?.name ?? "Other project";
    const detail = c.label === c.handle ? (here ? "Agent here" : place) : `${c.label}, ${here ? "agent here" : place}`;
    return { kind: "agents", insert: `@${c.handle} `, name: `@${c.handle}`, detail };
  });
  // A message to an Owner's own agent goes to it alone: an invited person's starts with its name.
  const owned: Choice[] = limitedChannel(p.id) || (guest && !leading) ? [] : knownMentions(p).filter(isOwnerAgentMention)
    .filter((m) => mentionKey(m.handle).startsWith(mentionKey(query)))
    .map((m) => ({ kind: "agents", insert: `@${m.handle} `, name: `@${m.handle}`, detail: guest && m.owned.member === joinedIn(p.id)?.member ? "Your agent" : whoseAgent(m.owned) }));
  // Anyone can mention the project's other people, anywhere in a message; it doesn't send to them.
  // A guest's message goes to one agent, so a guest is offered only the group of people.
  // Yoke's customer success group: a pick opens a conversation with them beside the chat and writes
  // nothing into the draft.
  const support: Choice[] = supportChoices(data.support, query).map((m) => ({ kind: "people", insert: null, name: spelled(m.name), detail: "Yoke support", data: m }));
  const people = [...personChoices(p, query), ...groupChoices(p, query, !guest), ...support];
  // Guests reach the room's own agents and tasks.
  if (guest) return { people, agents: [...cooks, ...owned], chats, epics, tasks, library };
  // Only this project's Concierge, by the one name it shows everywhere, and the remote agents.
  const remote = ownProjects().filter((x) => x.id !== p.id && isRemoteAgent(x));
  const here = [p, ...remote].flatMap((x) => mentionables([x]).slice(0, 1));
  const kitchens: Choice[] = completions(query, here).map((c) => ({ kind: "agents", insert: `@${c.handle} `, name: `@${c.handle}`, detail: state.projects.find((x) => x.id === c.project)?.name ?? "" }));
  const bots: Choice[] = botSuggestions(query, chat.bots).map((s) =>
    s.kind === "alias" ? { kind: "agents", insert: s.insert, name: `@${s.alias}`, detail: "Plow chat" } : { kind: "agents", insert: null, name: "@grok", detail: s.label },
  );
  // The host's other projects on this Mac, each by its Concierge, which a mention sends to.
  const others = ownProjects().filter((x) => x.id !== p.id && !isRemoteAgent(x));
  const projects: Choice[] = completions(query, others.flatMap((x) => mentionables([x]).slice(0, 1)))
    .map((c) => ({ kind: "projects", insert: `@${c.handle} `, name: state.projects.find((x) => x.id === c.project)?.name ?? `@${c.handle}`, detail: "" }));
  // Two projects of one name are told apart by the handle each inserts.
  for (const c of projects) if (projects.some((o) => o !== c && o.name === c.name)) c.detail = c.insert!.trim();
  return { people, agents: [...kitchens, ...cooks, ...owned, ...bots], chats, epics, tasks, library, memories, projects };
}

/** @all, @all-people and @all-agents, as far as they reach someone from this composer. */
function groupChoices(p: Project, query: string, agents: boolean): Choice[] {
  const known = knownMentions(p);
  const people = known.some((m) => isPersonMention(m) && !m.person.self);
  return completions(query, offeredGroups(known.filter(isGroupMention), { people, agents }))
    .map((m) => ({ kind: "people", insert: `@${m.handle} `, name: `@${m.handle}`, detail: spelled(m.label) }));
}

/** The project's people whose handle starts with `query`, each once, shown by full name and
 *  inserted as the handle the chat shows as theirs; the writer last, to leave themself a reminder. */
function personChoices(p: Project, query: string): Choice[] {
  const q = mentionKey(query);
  const seen = new Set<string>();
  const people = knownMentions(p).filter(isPersonMention);
  return [...people.filter((m) => !m.person.self), ...people.filter((m) => m.person.self)].flatMap((m) => {
    if (!mentionKey(m.handle).startsWith(q) || seen.has(m.label.toLowerCase())) return [];
    seen.add(m.label.toLowerCase());
    return [{ kind: "people" as const, insert: `@${m.handle} `, name: spelled(m.label), detail: m.person.self ? "You" : "" }];
  });
}

export interface MentionMenu {
  open(): boolean;
  hide(): void;
  /** Take a key the open menu answers to; true when it did. */
  key(e: KeyboardEvent): boolean;
}

/** Menus made so far: the chat's and a card's can be on the page together, each with its own ids. */
let menus = 0;

/** The @ menu for the message box `text`, drawn at the top of `box`. */
export function mentionMenu(opts: {
  text: TextBox;
  box: HTMLElement;
  /** The project the box writes to now; null when it writes to none. */
  project: () => Project | null;
  /** What a picked row writes in place of the @ and what was typed after it; nothing when the pick
   *  did something else instead. */
  accept: (c: Choice, p: Project) => string | undefined;
  write: (draft: string) => void;
  /** Whether to offer a row; every row without it. */
  offers?: (c: Choice) => boolean;
}): MentionMenu {
  const { text, box } = opts;
  const menuId = `mention-group-${++menus}`;
  const list = h("div", { class: "mentions", id: `mention-menu-${menus}`, role: "listbox", "aria-label": "Mention", hidden: "" });
  box.prepend(list);
  const offered = (all: Partial<Record<MentionKind, Choice[]>>) =>
    opts.offers ? Object.fromEntries(Object.entries(all).map(([kind, cs]) => [kind, cs.filter(opts.offers!)])) : all;
  let rows: MenuRow[] = [];
  let selected = 0;
  /** The groups opened past their first rows, for the mention at `openAt`. */
  let opened = new Set<MentionKind>();
  let openAt = -1;
  /** The project the open menu was drawn for. */
  let menuFor = "";

  /** A name is typed at a caret: with words selected, Return does what it does in the box instead of putting one over them. */
  const wordsPicked = () => text.selectionStart !== text.selectionEnd;
  // Listened for only while the list is open, so a box taken apart leaves nothing on the page.
  const reselected = () => {
    if (wordsPicked()) hide();
  };
  function hide() {
    document.removeEventListener("selectionchange", reselected);
    // The next @ reads again, showing what was kept until then.
    const kept = list.hidden ? undefined : menuData.get(menuFor);
    if (kept) kept.at = 0;
    rows = [];
    opened = new Set();
    openAt = -1;
    list.hidden = true;
    pointBoxTo(text, list, undefined);
  }
  /** What a row is, so a redraw keeps the highlight on it. */
  function rowKey(row: MenuRow | undefined): string | undefined {
    return !row ? undefined : "more" in row ? `more:${row.more}` : `${row.item.kind}:${row.item.bead ?? row.item.insert ?? row.item.name}`;
  }
  /** `keep` is the row to highlight: its place, or what it is. */
  function suggest(keep?: number | string) {
    selected = typeof keep === "number" ? keep : 0;
    const at = !wordsPicked() && mentionAt(text.value, text.selectionStart ?? text.value.length);
    const p = opts.project();
    if (!at || !p) {
      hide();
      return;
    }
    if (at.start !== openAt) {
      opened = new Set();
      openAt = at.start;
    }
    menuFor = p.id;
    const data = menuDataFor(p, () => {
      // Draw again with what the read brought while the same mention is being typed, even if
      // nothing matched before it came. By id: reading the project list again replaces the object.
      if (opts.project()?.id === p.id && openAt === at.start) suggest(rowKey(rows[selected]));
    });
    const groups = menuGroups(offered(choicesFor(p, at.query, !text.value.slice(0, at.start).trim(), data)), opened);
    rows = menuRows(groups);
    if (typeof keep === "string") selected = Math.max(rows.findIndex((r) => rowKey(r) === keep), 0);
    selected = Math.min(selected, Math.max(rows.length - 1, 0));
    let n = 0;
    list.replaceChildren(
      ...groups.map((g) => {
        const title = h("div", { class: "mention-group-title", id: `${menuId}-${g.kind}` }, g.title);
        const items = g.items.map((c) => {
          const index = n++;
          const li = h("li", { role: "option", class: "mention-row", "data-kind": c.kind },
            icon(KIND_ICONS[c.kind], 15), h("div", { class: "mention-text" }, h("b", {}, c.name), ...(c.detail ? [" ", h("span", {}, c.detail)] : [])));
          li.addEventListener("mousedown", (e) => {
            e.preventDefault();
            pick(index);
          });
          return li;
        });
        if (g.more) {
          const index = n++;
          const more = h("li", { role: "option", class: "mention-more" }, `${g.more} more`);
          more.addEventListener("mousedown", (e) => {
            e.preventDefault();
            pick(index);
          });
          items.push(more);
        }
        return h("div", { class: "mention-group", role: "group", "aria-labelledby": `${menuId}-${g.kind}` }, title, h("ul", {}, ...items));
      }),
    );
    list.hidden = rows.length === 0;
    if (rows.length) document.addEventListener("selectionchange", reselected);
    markChoice();
  }
  function markChoice() {
    const options = [...list.querySelectorAll<HTMLElement>('[role="option"]')];
    options.forEach((li, i) => {
      // Its place and what it is, so another row in that place is another one to a screen reader.
      li.id = `${list.id}-${i}-${encodeURIComponent(rowKey(rows[i]) ?? "")}`;
      li.setAttribute("aria-selected", String(i === selected));
    });
    pointBoxTo(text, list, options[selected]);
    options[selected]?.scrollIntoView?.({ block: "nearest" });
  }
  /** Take row `at`: a group's "N more" opens that group, keeping the place; any other row is
   *  written into the draft. */
  function pick(at: number) {
    const row = rows[at];
    if (!row) return;
    if ("more" in row) {
      opened.add(row.more);
      suggest(at);
      text.focus();
      return;
    }
    accept(row.item);
  }
  /** Write row `c` into the draft, or do what it opens. */
  function accept(c: Choice) {
    hide();
    const p = opts.project();
    const insert = p ? opts.accept(c, p) : undefined;
    if (insert === undefined) return;
    const caret = text.selectionStart ?? text.value.length;
    const at = mentionAt(text.value, caret);
    if (!at) return;
    opts.write(text.value.slice(0, at.start) + insert + text.value.slice(caret));
    text.selectionStart = text.selectionEnd = at.start + insert.length;
    text.focus();
  }

  text.addEventListener("input", () => suggest());
  // Sent or replaced with the box still focused: the @ the menu was for is gone.
  text.addEventListener(DRAFT_REPLACED, () => mentionAt(text.value, text.selectionStart) || hide());
  return {
    open: () => rows.length > 0 && !wordsPicked(),
    hide,
    key(e) {
      // A key can come ahead of the selection's own event. Escape closes the list below.
      if (rows.length && e.key !== "Escape" && wordsPicked()) hide();
      if (rows.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        e.stopPropagation();
        selected = stepRow(selected, e.key === "ArrowDown" ? 1 : -1, rows.length);
        markChoice();
      } else if (rows.length && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey))) {
        e.preventDefault();
        e.stopPropagation();
        pick(selected);
      } else if (e.key === "Escape") {
        // Closing the menu is all Esc does while it is open.
        if (rows.length) {
          e.preventDefault();
          e.stopPropagation();
        }
        hide();
      } else return false;
      return true;
    },
  };
}
