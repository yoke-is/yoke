/** The Inbox's Merge approvals: each task that waits on the person's yes to merge a pull request,
 *  as its Unblock note asks for it. Its title opens the task beside the Inbox. Review opens the task's approval card, which checks the pull
 *  request and holds Approve; nothing is approved from the list. */
import { TriangleAlert } from "lucide";
import { call, inboxShown, render, state } from "../app";
import { UNBLOCK, unblockPlan, type Comment } from "../boardLogic";
import { notedBeads } from "../chat";
import { button, focusKeyed, h } from "../dom";
import { firstLine } from "../attention";
import { mergePrs, taskCard } from "../inboxCardLogic";
import type { Priority } from "../inboxPriority";
import { kitchenLabel } from "../logic";
import { keepAsks, orphanAsks, setAskHandled, type KeptAsk } from "../mergeAskStore";
import { SOON } from "../renderSoon";
import type { TaskNews } from "../taskNews";
import { opensInboxTask, openInboxTask } from "./chatTaskPanel";
import { priorityIcon } from "./chiclet";
import { icon } from "./icons";
import { prPill } from "./prPill";
import { offerUndo, type Handled } from "./inboxHandled";

export const MERGE_APPROVALS = "Merge approvals";

/** A task that may be asking for a merge: labelled needs-you, or news that it is blocked. */
export interface Waiting {
  project: string;
  id: string;
  news?: TaskNews;
}

export interface MergeAsk extends Waiting {
  title: string;
  /** Why it waits on the person, when its agent said. */
  why: string;
  prs: { repo: string | null; number: number }[];
}

/** How often an Inbox on screen reads the tasks' comments again: the backend then reads only a
 *  task whose comment count moved. */
const READ_MS = 60_000;

interface Read {
  /** The tasks it was asked about. */
  ids: string;
  at: number;
  loading: boolean;
  comments: Map<string, Comment[]>;
}
const reads = new Map<string, Read>();
/** Redraws an Inbox left on screen, so it reads again. */
let again: ReturnType<typeof setTimeout> | undefined;

/** Read the comments of the tasks waiting in each project, where their Unblock notes are. */
export function readMergeAsks(waiting: readonly Waiting[], now = Date.now()) {
  const byProject = new Map<string, Set<string>>();
  for (const w of waiting) byProject.set(w.project, (byProject.get(w.project) ?? new Set()).add(w.id));
  for (const [project, set] of byProject) {
    const beads = [...set].sort();
    const ids = beads.join(" ");
    const last = reads.get(project);
    if (last?.loading || (last?.ids === ids && now - last.at < READ_MS)) continue;
    const read: Read = { ids, at: now, loading: true, comments: last?.comments ?? new Map() };
    reads.set(project, read);
    void call<Record<string, Comment[] | null> | null>("bead_blocked_comments", { id: project, beads }).then(
      (got) => {
        const before = JSON.stringify([...read.comments]);
        // A task whose read failed answers null: what was read of it before stands.
        const next = new Map([...read.comments].filter(([id]) => set.has(id)));
        for (const [id, comments] of Object.entries(got ?? {})) if (Array.isArray(comments)) next.set(id, comments);
        read.comments = next;
        read.loading = false;
        if (JSON.stringify([...next]) !== before) render(SOON);
      },
      () => {
        read.loading = false;
      },
    ).finally(() => {
      clearTimeout(again);
      again = setTimeout(() => {
        if ((inboxShown() || (state.mode.kind === "view" && state.view === "catchup")) && !document.hidden) render(SOON);
      }, READ_MS);
    });
  }
}

/** Read this project's notes again at the next draw: one was just approved. */
export function rereadMergeAsks(project: string) {
  const read = reads.get(project);
  if (read) read.at = -Infinity;
}

/** The words of a task's latest Unblock note, empty when it has none, as the backend keeps them with
 *  a checklist item (`ask_in` in src-tauri/src/hands.rs). Undefined until its comments are read. */
export function askOf(project: string, id: string): string | undefined {
  const comments = reads.get(project)?.comments.get(id);
  const note = comments && [...comments].reverse().find((c) => UNBLOCK.test(c.text.replace(/\r\n?/g, "\n")));
  return comments && (note?.text ?? "").replace(/\s+/g, " ").trim();
}

/** The waiting tasks whose Unblock note asks for approval to merge a pull request it names, each
 *  once. A task whose comments aren't read yet isn't among them. */
export function mergeAsks(waiting: readonly Waiting[]): MergeAsk[] {
  const seen = new Set<string>();
  const beads = new Map<string, ReturnType<typeof byId>>();
  return waiting.flatMap((w) => {
    const key = `${w.project} ${w.id}`;
    const comments = reads.get(w.project)?.comments.get(w.id);
    if (!comments || seen.has(key)) return [];
    if (!beads.has(w.project)) beads.set(w.project, byId(w.project));
    const all = beads.get(w.project)!;
    const bead = all.get(w.id);
    const plan = bead ? unblockPlan(bead, all, comments) : null;
    const card = plan?.approve ? taskCard(plan) : null;
    const prs = card && mergePrs(card);
    if (!bead || !prs) return [];
    seen.add(key);
    return [{ ...w, title: bead.title, why: plan?.blocker ?? "", prs }];
  });
}

/** A waiting task with its comments as last read; null until they are. */
export function waitingNote(project: string, id: string) {
  const comments = reads.get(project)?.comments.get(id);
  const all = byId(project);
  const bead = all.get(id);
  return comments && bead ? { bead, all, comments } : null;
}

const byId = (project: string) => new Map(notedBeads(project).map((b) => [b.id, b]));

/** GitHub's owner/name for a repository an agent wrote in short, or left out, by project; null
 *  while it isn't known. */
const repos = new Map<string, { at: number; repo: string | null }>();

const isAddress = (repo: string | null): repo is string => !!repo && /^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repo);

function fullRepo(project: string, pr: { repo: string | null; number: number }, now: number): string | null {
  if (isAddress(pr.repo)) return pr.repo;
  const key = `${project} ${pr.repo ?? ""}`;
  const known = repos.get(key);
  if (!known?.repo && (!known || now - known.at > READ_MS)) {
    repos.set(key, { at: now, repo: null });
    void call<{ repo: string } | null>("pull_request", { id: project, repo: pr.repo, number: pr.number, destinationOnly: true }).then(
      (info) => {
        if (!info?.repo) return;
        repos.set(key, { at: now, repo: info.repo });
        render(SOON);
      },
      () => {},
    );
  }
  return known?.repo ?? null;
}

const named = (ask: { project: string; prs: MergeAsk["prs"] }, now: number) => ask.prs.map((pr) => ({ repo: fullRepo(ask.project, pr, now) ?? pr.repo, number: pr.number }));

/** Keep what each project is asking, and when the person handled it (`handledAt`), for when that
 *  project is gone. One whose comments haven't been read keeps what it had. */
export function rememberMergeAsks(asks: readonly MergeAsk[], waiting: readonly Waiting[], handledAt: (project: string, id: string) => number | undefined, now = Date.now()) {
  for (const project of new Set(waiting.map((w) => w.project))) {
    const read = reads.get(project);
    if (!read || !waiting.every((w) => w.project !== project || read.comments.has(w.id))) continue;
    keepAsks(project, asks.filter((a) => a.project === project).map((a) => {
      const handled = handledAt(project, a.id);
      return { project, id: a.id, title: a.title, prs: named(a, now), ...(handled === undefined ? {} : { handled }) };
    }));
  }
  // Nothing waits in a project whose tasks are read: it asks for nothing now.
  for (const p of state.projects) if (!waiting.some((w) => w.project === p.id) && notedBeads(p.id).length) keepAsks(p.id, []);
}

/** Merge approvals whose project is no longer in Yoke; none until the project list is read. */
export function orphanMergeAsks(now = Date.now()): KeptAsk[] {
  return state.loaded && !state.loadError ? orphanAsks(state.projects.map((p) => p.id), now) : [];
}

/** Those still waiting for the person to look at them. */
export const waitingOrphans = (now = Date.now()) => orphanMergeAsks(now).filter((a) => a.handled === undefined);

const orphanKey = (a: KeptAsk) => `orphan ${a.project} ${a.id}`;

function setOrphan(ask: KeptAsk, handled: boolean) {
  setAskHandled(ask, handled, Date.now());
  if (handled) offerUndo(orphanKey(ask));
  render();
}

/** Those the person marked handled, for the Inbox's Handled list. */
export const handledOrphans = (now = Date.now()): Handled[] =>
  orphanMergeAsks(now).filter((a) => a.handled !== undefined).map((a) => ({ key: orphanKey(a), title: firstLine(a.title, 200), where: "Project unavailable", at: a.handled, putBack: () => setOrphan(a, false) }));

const SHOWN_PRS = 3;

function askItem(ask: MergeAsk, p: Priority, now: number, review: () => void, handled: (() => void) | null): HTMLElement {
  const project = state.projects.find((x) => x.id === ask.project);
  const prs = named(ask, now);
  const more = prs.length - SHOWN_PRS;
  const open = focusKeyed(button("Review", review, "merge-review"), `inbox:merge:${ask.project}:${ask.id}`);
  open.setAttribute("aria-label", `Review ${ask.title}`);
  const title = opensInboxTask(button(firstLine(ask.title, 200), () => openInboxTask(ask.project, ask.id, title), "task-open"), ask.project, ask.id);
  return h("li", { class: "merge-ask" },
    h("div", { class: "merge-ask-about" },
      h("div", { class: "merge-ask-where" },
        priorityIcon(p),
        h("strong", {}, project?.name ?? ""),
        project ? h("span", { class: "muted" }, project.subtitle?.trim() || kitchenLabel(project)) : null,
        ...prs.slice(0, SHOWN_PRS).map((pr) => prPill({ kind: "pr", text: `${pr.repo ?? "PR"} #${pr.number}`, ...pr }, ask.project)),
        more > 0 ? h("span", { class: "muted" }, `and ${more} more`) : null),
      h("strong", { class: "merge-ask-title" }, title),
      ask.why ? h("p", { class: "merge-ask-why muted" }, firstLine(ask.why, 240)) : null),
    h("div", { class: "merge-ask-actions" }, open, handled ? button("Mark handled", handled, "link") : null));
}

function orphanItem(ask: KeptAsk): HTMLElement {
  // Only an owner/name is an address; a bare number belonged to the project that is gone.
  const at = ask.prs.find((pr) => isAddress(pr.repo));
  const source = at ? button("View source", () => void call("open_url", { url: `https://github.com/${at.repo}/pull/${at.number}` }).catch((e) => console.error("open PR", e)), "merge-source") : null;
  source?.setAttribute("title", "Open the pull request on GitHub");
  const numbers = ask.prs.map((pr) => `${isAddress(pr.repo) ? `${pr.repo} ` : "PR "}#${pr.number}`).join(", ");
  return h("li", { class: "merge-ask unavailable" },
    h("div", { class: "merge-ask-about" },
      h("div", { class: "merge-ask-where" }, icon(TriangleAlert, 14), h("strong", {}, "Project unavailable"), h("span", {}, numbers)),
      h("strong", { class: "merge-ask-title" }, firstLine(ask.title, 200)),
      h("p", { class: "merge-ask-why" }, at ? "This request's project isn't in Yoke any more. Check its source before approving anything." : "This request's project isn't in Yoke any more, and its repository isn't known.")),
    h("div", { class: "merge-ask-actions" }, source, focusKeyed(button("Mark handled", () => setOrphan(ask, true), "link"), `inbox-handle ${orphanKey(ask)}`)));
}

/** The section, or null with nothing in it. `handled` gives an ask its Mark handled when a
 *  checklist item stands for it too. */
export function mergeSection(
  asks: readonly { item: MergeAsk; p: Priority }[],
  orphans: readonly KeptAsk[],
  now: number,
  review: (ask: MergeAsk) => void,
  handled: (ask: MergeAsk) => (() => void) | null,
): HTMLElement | null {
  if (!asks.length && !orphans.length) return null;
  const n = asks.length + orphans.length;
  return h("section", { class: "inbox-section merge-approvals", "aria-label": MERGE_APPROVALS },
    h("h2", {}, MERGE_APPROVALS, n ? h("span", { class: "inbox-count" }, String(n)) : null),
    h("ul", { class: "merge-asks" },
      ...asks.map(({ item, p }) => askItem(item, p, now, () => review(item), handled(item))),
      ...orphans.map(orphanItem)));
}
