// Discuss's Ideas: the project's ideas in a list beside the open one, whose sketches, files and
// Discussion are the ones a task's card has. Shown on the Mac that hosts the project.
import "./ideas.css";
import { Lightbulb, MessageSquare, Plus } from "lucide";
import { call, render, select, setView, state } from "../app";
import { closeIdeaSketch, pauseIdeaPages } from "../board";
import { chat, noteIdeas, threadTurns } from "../chat";
import { agentChatLog } from "../agentChatLogic";
import { button, focusKeyed, h } from "../dom";
import { discussionOf } from "../epicDiscussionLogic";
import { addedLine, groupIdeas, rowTime, type Idea, type IdeaGroup } from "../ideasLogic";
import { isUnconfirmed, plainWords, type Project } from "../logic";
import { initials } from "../memberAvatarsLogic";
import { memberAvatar } from "../photos";
import { viewerIn } from "../role";
import { ideaDetailsView } from "./boardView";
import { openChatTask } from "./chatTaskPanel";
import { icon } from "./icons";
import { noticeLine } from "./status";

const POLL_MS = 10_000;

/** What the last change did, with its Undo while there is one. */
interface Said {
  text: string;
  undo?: string;
  failed?: boolean;
}

interface Ideas {
  list: Idea[] | null;
  error: string | null;
  reading: boolean;
  /** How many changes made here have ended: a list read across one's end may predate it. */
  changes: number;
  /** Ideas being set aside, reopened or undone. */
  busy: Set<string>;
  /** The idea on the page. */
  shown: string | null;
  /** A person opened it, so a narrow window shows it in place of the list. */
  picked: boolean;
  /** The New idea form is in place of the page. */
  adding: boolean;
  form: NewIdea | null;
  said: Said | null;
}

const projects = new Map<string, Ideas>();
const shownKey = (project: string) => `yoke.idea:${project}`;

function ideasOf(project: string): Ideas {
  let at = projects.get(project);
  if (!at) {
    const shown = localStorage.getItem(shownKey(project));
    at = { list: null, error: null, reading: false, changes: 0, busy: new Set(), shown, picked: !!shown, adding: false, form: null, said: null };
    projects.set(project, at);
  }
  return at;
}

const why = (e: unknown) => plainWords(call, e, { failed: "something went wrong." });

async function read(p: Project) {
  const at = ideasOf(p.id);
  if (at.reading) return;
  at.reading = true;
  const before = JSON.stringify([at.list, at.error]);
  try {
    let from: number;
    let list: Idea[];
    do {
      from = at.changes;
      list = await call<Idea[]>("ideas_list", { id: p.id });
    } while (from !== at.changes);
    [at.list, at.error] = [list, null];
    noteIdeas(p.id, list);
  } catch (e) {
    at.error = why(e);
  } finally {
    at.reading = false;
  }
  if (JSON.stringify([at.list, at.error]) !== before) redraw(p);
}

function redraw(p: Project) {
  if (state.selected === p.id && state.view === "ideas") render();
}

let polling: { project: string; timer: number } | null = null;

function poll(p: Project) {
  if (polling?.project === p.id) return;
  stopPolling();
  polling = { project: p.id, timer: window.setInterval(() => { if (!document.hidden) void read(p); }, POLL_MS) };
  void read(p);
}

function stopPolling() {
  if (polling) window.clearInterval(polling.timer);
  polling = null;
}

/** Ideas is off screen: nothing polls. The open idea keeps its half-written message and drawing. */
export function leaveIdeas() {
  stopPolling();
  pauseIdeaPages();
}

/** Open idea `id`. False when the sketch open on the last one isn't kept yet, which then stays. */
async function show(p: Project, id: string): Promise<boolean> {
  const at = ideasOf(p.id);
  if (at.shown !== id && !(await closeIdeaSketch(p.id))) {
    at.adding = false;
    at.picked = true;
    redraw(p);
    return false;
  }
  at.shown = id;
  at.picked = true;
  at.adding = false;
  localStorage.setItem(shownKey(p.id), id);
  redraw(p);
  return true;
}

/** Open idea `id` of `project` in Ideas, from wherever it is named. */
export function openIdea(project: string, id: string) {
  const p = state.projects.find((x) => x.id === project);
  if (!p) return;
  if (state.selected !== project || state.mode.kind !== "view") select(project);
  const at = ideasOf(project);
  at.said = null;
  // A list from before it was added would open another idea in its place.
  if (at.list && !at.list.some((i) => i.id === id)) at.list = null;
  if (state.view !== "ideas") setView("ideas");
  void show(p, id);
}

/** The New idea form. It is kept until its idea is added, so going elsewhere loses no words. */
class NewIdea {
  readonly title = h("input", { type: "text", name: "idea-title", "aria-label": "Idea", placeholder: "The idea in a few words", maxlength: "200", autocomplete: "off" });
  readonly words = h("textarea", { name: "idea-words", rows: "4", "aria-label": "More about it", placeholder: "More about it, if you like" });
  private readonly add = h("button", { type: "submit", class: "btn" }, "Add idea");
  private readonly cancel: HTMLButtonElement;
  private readonly error = h("p", { class: "error", role: "alert", hidden: "" });
  readonly el: HTMLFormElement;
  private saving = false;

  constructor(private readonly p: Project) {
    this.cancel = button("Cancel", () => {
      const at = ideasOf(p.id);
      at.adding = false;
      at.form = null;
      render();
    }, "btn idea-quiet");
    this.el = h("form", { class: "idea-form" }, h("h2", {}, "New idea"), this.title, this.words, this.error, h("div", { class: "idea-actions" }, this.add, this.cancel));
    this.title.addEventListener("input", () => this.ready());
    this.el.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.save();
    });
    this.words.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void this.save();
    });
    this.ready();
  }

  /** While it is being added the words hold still, so what is added is what the form shows. */
  private ready() {
    this.add.disabled = this.saving || !this.title.value.trim();
    this.add.textContent = this.saving ? "Adding…" : "Add idea";
    this.cancel.disabled = this.saving;
    this.title.readOnly = this.words.readOnly = this.saving;
  }

  private async save() {
    const [title, words] = [this.title.value.trim(), this.words.value.trim()];
    if (this.saving || !title) return;
    const at = ideasOf(this.p.id);
    this.saving = true;
    this.error.hidden = true;
    this.ready();
    let id: string;
    try {
      id = await call<string>("idea_create", { id: this.p.id, title, words });
    } catch (e) {
      this.saving = false;
      this.ready();
      this.error.textContent = isUnconfirmed(e) ? "Yoke can't tell whether this idea was added. Look for it in the list before you add it again." : `Couldn't add it: ${why(e)}`;
      this.error.hidden = false;
      // Someone who went on to another idea hears of it there.
      if (!at.adding) at.said = { text: `“${title}” may not have been added. Its words are under New idea.`, failed: true };
      at.changes++;
      void read(this.p);
      redraw(this.p);
      return;
    }
    const waiting = at.adding;
    at.changes++;
    at.form = null;
    at.adding = false;
    if (!at.list?.some((i) => i.id === id)) at.list = [{ id, title, words, by: viewerIn(this.p.id).name, created_at: new Date().toISOString(), comments: 0, set_aside: false }, ...(at.list ?? [])];
    at.said = { text: `Added “${title}”.`, undo: id };
    void read(this.p);
    // Someone who went on to another idea stays there.
    if (waiting) await show(this.p, id);
    else redraw(this.p);
  }
}

function startNew(p: Project) {
  const at = ideasOf(p.id);
  at.form ??= new NewIdea(p);
  at.adding = true;
  render();
  at.form.title.focus();
}

async function change(p: Project, idea: Idea, cmd: "idea_set_aside" | "idea_reopen" | "idea_undo") {
  const at = ideasOf(p.id);
  if (at.busy.has(idea.id)) return;
  at.busy.add(idea.id);
  redraw(p);
  let said: Said;
  try {
    await call<null>(cmd, { id: p.id, idea: idea.id });
    // Undo takes back a new idea or a reopening by setting the idea aside, and a setting aside by reopening it.
    const aside = cmd === "idea_undo" ? !idea.set_aside : cmd === "idea_set_aside";
    at.list = at.list?.map((i) => (i.id === idea.id ? { ...i, set_aside: aside } : i)) ?? null;
    said = cmd === "idea_undo" ? { text: `Undone. “${idea.title}” is ${aside ? "set aside" : "open again"}.` } : { text: aside ? `Set “${idea.title}” aside. Its words and discussion are kept.` : `“${idea.title}” is open again.`, undo: idea.id };
  } catch (e) {
    said = { text: isUnconfirmed(e) ? `Yoke can't tell whether “${idea.title}” changed. The list shows it once it's read again.` : `Couldn't change “${idea.title}”: ${why(e)}`, failed: true };
  } finally {
    at.busy.delete(idea.id);
  }
  at.changes++;
  at.said = said;
  void read(p);
  redraw(p);
}

function saidLine(p: Project, at: Ideas): HTMLElement | null {
  if (!at.said) return null;
  const { text, undo, failed } = at.said;
  const idea = undo ? at.list?.find((i) => i.id === undo) : undefined;
  const back = idea ? focusKeyed(button("Undo", () => void change(p, idea, "idea_undo"), "link"), `idea-undo:${p.id}`) : null;
  if (back && idea) back.disabled = at.busy.has(idea.id);
  return h("p", { class: `idea-said${failed ? " error" : ""}`, role: "status" }, text, back ? " " : null, back);
}

function talkOf(p: Project): Parameters<typeof groupIdeas>[1] {
  const turns = threadTurns(p.id);
  const log = agentChatLog(chat.threads.get(p.id) ?? []);
  return (id) => {
    const lines = discussionOf(turns, id, log);
    return { messages: lines.length, last: lines.length ? Math.max(...lines.map((l) => l.at)) : null };
  };
}

function listView(p: Project, at: Ideas, groups: IdeaGroup[], now: number): HTMLElement {
  return h("nav", { class: "idea-list", "aria-label": "Ideas", "data-scroll-scope": `ideas:${p.id}` }, ...groups.map((g) =>
    h("section", {}, h("h3", {}, g.title, " ", h("span", {}, String(g.rows.length))), ...g.rows.map(({ idea, entries, at: when }) => {
      const said = `${entries} in its discussion and sketches`;
      const row = focusKeyed(button([
        h("span", { class: "idea-row-title" }, idea.title),
        when === null ? null : h("time", {}, rowTime(when, now)),
        idea.words ? h("span", { class: "idea-row-words" }, idea.words) : null,
        h("span", { class: "idea-row-by" },
          idea.by ? memberAvatar(initials(idea.by), idea.by, null, null) : null, idea.by,
          entries ? h("span", { class: "idea-row-count", role: "img", "aria-label": said, title: said }, icon(MessageSquare, 13), String(entries)) : null),
      ], () => {
        at.said = null;
        void show(p, idea.id);
      }, "idea-row"), `idea:${idea.id}`);
      if (!at.adding && at.shown === idea.id) row.setAttribute("aria-current", "true");
      return row;
    }))));
}

function pageView(p: Project, at: Ideas, idea: Idea, group: string, now: number): HTMLElement {
  const act = focusKeyed(button(idea.set_aside ? "Reopen" : "Set aside", () => void change(p, idea, idea.set_aside ? "idea_reopen" : "idea_set_aside"), "btn idea-quiet"), `idea-act:${p.id}`);
  act.disabled = at.busy.has(idea.id);
  return h("section", { class: "idea-open", "aria-label": idea.title },
    h("header", {}, h("h2", {}, idea.title), act, h("p", { class: "muted" }, `${group} · ${addedLine(idea, now)}`)),
    ideaDetailsView(p, idea.id, (id) => openChatTask(p.id, id, null)));
}

export function ideasView(p: Project): HTMLElement {
  const at = ideasOf(p.id);
  poll(p);
  const now = Date.now();
  const add = () => focusKeyed(button([icon(Plus, 15), "New idea"], () => startNew(p), "btn idea-new"), `idea-new:${p.id}`);
  const main = (...body: (HTMLElement | null)[]) => {
    const open = at.adding || at.picked;
    return h("main", { class: `ideas${open ? " idea-picked" : ""}` }, noticeLine(),
      h("div", { class: "idea-bar" }, h("h1", {}, "Ideas"), h("p", { class: "muted" }, "Things to talk over before they become work."), add()),
      saidLine(p, at), at.error && at.list ? h("p", { class: "idea-said error", role: "status" }, `Couldn't read the ideas again: ${at.error}`) : null, ...body);
  };
  const state = (title: string, ...rest: (HTMLElement | null)[]) => {
    pauseIdeaPages();
    return h("div", { class: "idea-empty" }, icon(Lightbulb, 30), h("h2", {}, title), ...rest);
  };
  if (!at.list && !at.adding) return main(at.error
    ? state("Couldn't read the ideas", h("p", {}, at.error), button("Try again", () => void read(p), "btn"))
    : h("p", { class: "idea-said", role: "status" }, "Loading ideas…"));
  if (at.list && !at.list.length && !at.adding) return main(state("No ideas yet",
    h("p", {}, "Write one down in a sentence, then talk it over with people and agents."), add()));

  const groups = groupIdeas(at.list ?? [], talkOf(p));
  const found = groups.flatMap((g) => g.rows.map((r) => ({ idea: r.idea, group: g.title })));
  // The idea that was open is gone: the first shows, and a narrow window goes back to the list.
  if (at.list && !found.some((f) => f.idea.id === at.shown)) {
    at.shown = found[0]?.idea.id ?? null;
    at.picked = false;
  }
  const open = found.find((f) => f.idea.id === at.shown);
  const back = focusKeyed(button("‹ Ideas", () => {
    at.adding = at.picked = false;
    render();
  }, "link idea-back"), `idea-back:${p.id}`);
  if (at.adding || !open) pauseIdeaPages();
  const page = at.adding && at.form ? at.form.el : open ? pageView(p, at, open.idea, open.group, now) : null;
  return main(h("div", { class: `idea-columns${found.length ? "" : " no-list"}` }, found.length ? listView(p, at, groups, now) : null, h("div", { class: "idea-page-side" }, back, page)));
}
