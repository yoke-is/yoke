import "../deploy.css";
import { call, render, setView, swarmPreparing } from "../app";
import { used } from "../called";
import { sendMessage, threadTurns } from "../chat";
import { keepSettingsDraft, projectBox, settingsDraft } from "../settingsDrafts";
import { stop } from "../stop";
import { button, focusKeyed, h } from "../dom";
import { isRoomConversation, stripMarkers, type Turn } from "../thread";
import { showInChat } from "./chatView";
import { markdown } from "./markdownView";
import { rereadPrPills } from "./prPill";
import { plainSentence, type Project } from "../logic";
import { emptyTab, firstRequest, noAgents } from "./emptyTab";
import { firstDeploy, reloadPreview, sitePreview, type HeadChecks } from "./sitePreview";
import { reloadCi, starterCi } from "./starterCi";
import { COST } from "../knightwatchSettings";
import { knightwatchAsk, reloadAsk, type Ask, type Pull } from "./knightwatchAsk";
import { pullRequestSection, reloadPullCount, type OpenPull } from "./deployPulls";
import { mergeQueueSection, queuedNumbers } from "./mergeQueue";
import { reloadShipping, shippingSection } from "./shippingStats";

export interface DeployDiscovery {
  repository: string | null;
  methods: { name: string; evidence: string; candidate: boolean }[];
  instructions: string | null;
  warnings: string[];
  needs_instructions: boolean;
  knightwatch?: KnightwatchReview[];
  open_pulls?: OpenPull[] | null;
  head_checks?: HeadChecks | null;
}
export interface KnightwatchReview {
  pr: number;
  state: "approved" | "changes_requested" | "failed";
  reviewed_sha: string;
  at: string;
  current_head: string | null;
  stale: boolean;
  unchecked: boolean;
  reasons: string[];
  probes: string[];
}
const KW_LABEL = { approved: "Approved", changes_requested: "Changes requested", failed: "Review failed" } as const;
const short = (sha: string) => sha.slice(0, 7);

/** A stale verdict is for an older commit, and an unchecked one may be: either shows as that, never as its old verdict.
 *  With `ask`, every open pull request is listed, with what its review is doing and a way to ask for one. */
export function knightwatchSection(reviews: KnightwatchReview[], ask: Ask | null = null): HTMLElement | null {
  const pulls = ask?.pulls ?? null;
  if (!reviews.length && !ask) return null;
  const savedRow = (r: KnightwatchReview) => h("li", { "data-pr": String(r.pr) }, rowHead(r.pr, savedState(r)), ...verdict(r));
  const rows = pulls
    ? [...pulls.map(pull => {
      const saved = reviews.find(r => r.pr === pull.number);
      // The pull request's head as just read decides whether the verdict is still about it.
      return pullRow(pull, saved && { ...saved, current_head: pull.head, stale: saved.reviewed_sha !== pull.head, unchecked: false }, ask!);
    }), ...reviews.filter(r => !pulls.some(pull => pull.number === r.pr)).map(savedRow)]
    : reviews.map(savedRow);
  return h("section", { class: "deploy-kw", "aria-label": "Knightwatch reviews", ...(ask ? { "data-project": ask.project } : {}) },
    h("h3", {}, "Knightwatch reviews"),
    h("p", {}, "Saved by the Knightwatch CLI on this project's Mac. The newest review of each pull request."),
    ...(ask ? askNotes(ask) : []),
    h("ul", {}, ...rows));
}

const rowHead = (pr: number, [cls, label]: [string, string], title?: string, action?: HTMLElement | null) =>
  h("div", { class: "deploy-kw-head" }, h("strong", {}, `PR #${pr}`), title ? h("span", { class: "deploy-kw-title" }, title) : null,
    h("span", { class: `deploy-kw-state ${cls}` }, label), action ?? null);
const savedState = (r: KnightwatchReview): [string, string] => r.stale ? ["stale", "Stale"] : r.unchecked ? ["unchecked", "Unchecked"] : [r.state, KW_LABEL[r.state]];

function verdict(r: KnightwatchReview): (HTMLElement | null)[] {
  return [
    h("p", {}, r.stale && r.current_head
      ? `${KW_LABEL[r.state]} at ${short(r.reviewed_sha)}, but the pull request is now at ${short(r.current_head)}. Needs a new review.`
      : r.unchecked
        ? `${KW_LABEL[r.state]} at ${short(r.reviewed_sha)}. Couldn't check whether the pull request has moved on since.`
        : [`Reviewed ${short(r.reviewed_sha)}`, r.at].filter(Boolean).join(" · ")),
    !r.stale && r.state !== "approved" && r.probes.length ? h("div", {}, h("p", { class: "deploy-kw-probes-label" }, "Blocking probes"), h("ul", { class: "deploy-kw-probes" }, ...r.probes.map(p => h("li", {}, p)))) : null,
    !r.stale && r.state !== "approved" && !r.probes.length ? h("p", {}, r.reasons.join(" ")) : null,
  ];
}

/** A finished verdict on the current commit needs no button: the CLI would only answer it again. */
function pullRow(pull: Pull, saved: KnightwatchReview | undefined, ask: Ask): HTMLElement {
  const current = saved && !saved.stale && saved.state !== "failed";
  const busy = pull.review === "pending" || pull.review === "running";
  const state: [string, string] = pull.review === "running" ? ["running", "Reviewing"]
    : pull.review === "pending" ? ["pending", "Waiting"]
    : pull.review === "failed" && !current ? ["failed", KW_LABEL.failed]
    : saved ? savedState(saved) : ["none", "No verdict"];
  const sending = ask.asking === pull.number;
  const go = !pull.refused && !busy && !current && ask.mode !== "off" && ask.setup?.ready
    ? button(sending ? "Asking…" : saved || pull.review === "failed" ? "Review again" : "Review now", () => ask.review(pull.number), "deploy-kw-review") : null;
  if (go) { focusKeyed(go, `deploy-kw-review:${pull.number}`, `deploy-pull:${pull.number}`); go.disabled = ask.asking !== null; go.setAttribute("aria-label", `${go.textContent} PR #${pull.number}`); }
  return h("li", { "data-pr": String(pull.number) },
    rowHead(pull.number, state, pull.title, go),
    ...(pull.review === "running" ? [h("p", { role: "status" }, "Reviewing on this Mac. This usually takes a few minutes.")]
      : pull.review === "pending" ? [h("p", { role: "status" }, ask.setup && !ask.setup.ready ? "Starts once setup is done." : "Waiting for its turn. Reviews run one at a time.")]
      : pull.review === "failed" && !current ? [h("p", {}, "The last review of this commit didn't finish, so there is no verdict.")]
      : saved ? verdict(saved) : pull.refused ? [] : [h("p", {}, `No saved review was found. The pull request is at ${short(pull.head)}.`)]),
    pull.refused ? h("p", {}, pull.refused) : null);
}

function askNotes(ask: Ask): (HTMLElement | null)[] {
  const error = ask.error ? h("p", { role: "alert" }, ask.error) : null;
  if (ask.mode === "off") return [h("p", {}, "Knightwatch is off for this project. Turn it on in Settings to ask for a review."), error];
  if (!ask.pulls) return [error];
  const setup = ask.setup;
  const install = focusKeyed(button(ask.installing ? "Installing…" : "Install Knightwatch", ask.install, "deploy-kw-install"), "deploy-kw-install");
  install.disabled = ask.installing;
  return [
    h("p", {}, `${ask.mode === "automatic" ? "New commits are reviewed on their own, except on pull requests from forks." : "Reviews run only when you ask."} ${COST} Nothing is posted to GitHub.`),
    setup && !setup.ready ? h("div", { class: "deploy-warning" }, h("strong", {}, "Setup needed"), h("ul", {}, ...setup.missing.map(m => h("li", {}, m))), setup.installed ? null : install) : null,
    !setup && !error ? h("p", { role: "status" }, "Checking setup…") : null,
    error,
    ask.pulls.length ? null : h("p", {}, "No open pull requests."),
  ];
}
type Loaded = { value?: DeployDiscovery; error?: string; loading: boolean; sending: boolean; sent: boolean; sendError?: string; watching?: ReturnType<typeof setInterval>; draft?: string; saving?: "Saving…" | "Saved"; saveError?: string;
  /** Whether "Or write it yourself" is open, once it was opened or closed. */ writing?: boolean;
  /** The saved note open for editing, as typed so far. */ editing?: string; changing?: boolean; changeError?: string;
  /** Whether the other ways to say how it ships are open, once they were opened or closed. */ already?: boolean;
  /** The last edit or clear: the note before it, which Undo puts back, and the note it left (null when cleared). */ undo?: { was: string; left: string | null } };
/** How often, and for how long, the tab looks for the note the Concierge was asked to write. */
export const NOTE_POLL_MS = 20_000;
export const NOTE_POLL_TRIES = 30;

/** After the request is sent, read the note until it is there, so the answer shows in the tab
 *  without a Refresh. Only the note: the rest of the tab's reads (GitHub's among them) aren't
 *  repeated for it. Quiet: a failed read just waits for the next one. */
function watchNote(p: Project, state: Loaded) {
  clearInterval(state.watching);
  let tries = 0;
  let reading = false;
  state.watching = setInterval(() => {
    // The global stop ends it; a read still out is never doubled.
    if (stop.state?.stopped || ++tries > NOTE_POLL_TRIES || state.value?.instructions) return void clearInterval(state.watching);
    if (reading) return;
    reading = true;
    void call<string | null>("deploy_note_read", { id: p.id }).then((note) => {
      if (!note || !state.value) return;
      clearInterval(state.watching);
      // A note that couldn't be read, or was too long, when the tab opened is there now.
      const warnings = state.value.warnings.filter((w) => !w.startsWith("The deployment note "));
      state.value = { ...state.value, instructions: note, needs_instructions: false, warnings };
      state.sent = false;
      render();
    }, () => {}).finally(() => (reading = false));
  }, NOTE_POLL_MS);
}

/** Ship's ways to say how a project ships, folded while nothing has shipped. Opened or closed, it stays so
 *  across redraws; until then, a note half typed or a request that failed opens it. */
function already(state: Loaded, ...content: (Node | null)[]): HTMLElement {
  const el = h("details", { class: "deploy-already", ...(state.already ?? (state.draft || state.sendError) ? { open: "" } : {}) }, ...content) as HTMLDetailsElement;
  el.addEventListener("toggle", () => { if (el.isConnected) state.already = el.open; });
  return el;
}

/** The person writes the note themselves: how it ships, or a link to where that is written down. */
function writeNote(p: Project, state: Loaded, refresh: () => void | Promise<void>): HTMLElement {
  const box = h("textarea", { class: "deploy-note-text", rows: "4", "aria-label": "How this project ships", placeholder: "For example: this ships through the release workflow in GitHub Actions, with its link" }) as HTMLTextAreaElement;
  focusKeyed(box, "deploy-note-text", "deploy-note-write");
  box.value = state.draft ?? "";
  box.addEventListener("input", () => (state.draft = box.value));
  box.addEventListener("input", () => keepSettingsDraft(noteDraft(p.id), box.value || null));
  // The form goes once the saved note is read back, and words typed meanwhile would go with it.
  box.readOnly = !!state.saving;
  const save = button(state.saving ?? "Save note", () => {
    const text = box.value.trim();
    if (!text) return box.focus();
    state.saving = "Saving…";
    state.saveError = undefined;
    render();
    const saved = call("deploy_note_save", { id: p.id, text });
    // A failure's reason shows inside both folds, so it opens them even after they were closed.
    saved.catch(() => { state.already = state.writing = undefined; });
    saved.then(
      () => { keepSettingsDraft(noteDraft(p.id), null); state.saving = "Saved"; return refresh(); },
      (e) => { state.saveError = plainSentence(call, e, { from: "the project's Mac", failed: "Yoke couldn't save the note." }); },
    ).finally(() => { if (!state.saveError) state.writing = undefined; state.saving = undefined; render(); });
  }, "deploy-note-save");
  focusKeyed(save, "deploy-note-save", "deploy-note-text");
  save.disabled = !!state.saving;
  const form = h("details", { class: "deploy-note-write", ...(state.writing ?? state.draft ? { open: "" } : {}) },
    focusKeyed(h("summary", {}, noAgents(p) ? "Write it yourself" : "Or write it yourself"), "deploy-note-write"),
    h("p", {}, "Saved as .yoke/deploy.md in the project. Nothing is deployed."),
    box, save,
    state.saveError ? h("p", { role: "alert" }, state.saveError) : null);
  // One drawn open says so a moment later, when it may have been replaced.
  form.addEventListener("toggle", () => { if (form.isConnected) state.writing = form.open; });
  return form;
}
/** Each project's note and Concierge reply as last drawn. */
const bodies = new Map<string, { text: string; el: HTMLElement }>();
/** Text drawn from Markdown. While focus is on a link or button in it, one that came in late (a pull
 *  request's pill) included, a redraw with the same words keeps the element. Otherwise it is drawn
 *  anew, which tries a failed read again; so it is with focus on a page's card, whose buttons change it. */
function noteBody(p: Project, text: string, kind: "note" | "reply"): HTMLElement {
  const key = `${kind}:${p.id}`;
  const drawn = bodies.get(key);
  const at = document.activeElement;
  if (drawn?.text === text && at && drawn.el.contains(at) && !at.closest(".page-preview")) {
    rereadPrPills(drawn.el);
    return drawn.el;
  }
  const el = h("div", { class: "deploy-note-body" }, ...markdown(text, undefined, undefined, "", undefined, p.id, undefined, /* agent */ kind === "reply"));
  bodies.set(key, { text, el });
  return el;
}
/** Send `text` as the note in place of `previous`, the note shown: empty text clears it. */
function changeNote(p: Project, state: Loaded, refresh: () => void, text: string, previous: string | null, undo: string | undefined) {
  const left = text ? `${text.trim()}\n` : null;
  if (state.changing) return;
  state.changing = true;
  state.changeError = undefined;
  render();
  call("deploy_note_save", { id: p.id, text, ...(previous === null ? {} : { previous }) }).then(
    () => { state.editing = undefined; state.undo = undo === undefined ? undefined : { was: undo, left }; refresh(); },
    (e) => { state.changeError = plainSentence(call, e, { from: "the project's Mac", failed: "Yoke couldn't save the note." }); },
  ).finally(() => { state.changing = false; render(); });
}

/** The saved note, with its links working, and Edit and Clear. */
function savedNote(p: Project, note: string, state: Loaded, refresh: () => void): HTMLElement {
  const busy = !!state.changing;
  const error = state.changeError ? h("p", { role: "alert" }, state.changeError) : null;
  const head = [h("h3", {}, "Project deployment note"), h("p", {}, ".yoke/deploy.md · project guidance, not an executed deployment")];
  if (state.editing !== undefined) {
    const box = h("textarea", { class: "deploy-note-text", rows: "8", "aria-label": "Deployment note" }) as HTMLTextAreaElement;
    focusKeyed(box, "deploy-note-text");
    box.value = state.editing;
    box.readOnly = busy;
    box.addEventListener("input", () => (state.editing = box.value));
    const save = button(busy ? "Saving…" : "Save note", () => {
      const text = box.value.trim();
      if (!text) return box.focus();
      changeNote(p, state, refresh, text, note, note);
    }, "deploy-note-save");
    const cancel = button("Cancel", () => { state.editing = undefined; state.changeError = undefined; render(); }, "deploy-note-cancel");
    focusKeyed(save, "deploy-note-save", "deploy-note-text");
    focusKeyed(cancel, "deploy-note-cancel", "deploy-note-edit");
    save.disabled = cancel.disabled = busy;
    return h("section", { class: "deploy-note" }, ...head, box, h("div", { class: "deploy-note-actions" }, save, cancel), error);
  }
  const edit = button("Edit", () => { state.editing = note.trim(); state.changeError = undefined; render(); }, "deploy-note-edit");
  const clear = button(busy ? "Clearing…" : "Clear", () => changeNote(p, state, refresh, "", note, note), "deploy-note-clear");
  focusKeyed(edit, "deploy-note-edit", "deploy-note-text");
  focusKeyed(clear, "deploy-note-clear");
  edit.disabled = clear.disabled = busy;
  return h("section", { class: "deploy-note" }, ...head,
    noteBody(p, note, "note"),
    h("div", { class: "deploy-note-actions" }, edit, clear), error);
}

/** Undo for the last edit or clear, only while the note is still the one that change left: a note
 *  written since, by the Concierge or anyone, is never replaced by it. */
function undoNote(p: Project, state: Loaded, refresh: () => void, now: string | null): HTMLElement | null {
  const last = state.undo;
  if (!last || now !== last.left) return null;
  const undo = button(state.changing ? "Undoing…" : "Undo", () => changeNote(p, state, refresh, last.was, last.left, undefined), "deploy-note-undo");
  focusKeyed(undo, "deploy-note-undo");
  undo.disabled = !!state.changing;
  const status = h("p", { class: "deploy-note-undone", role: "status" }, now === null ? "Deployment note cleared." : "Deployment note saved.", " ", undo);
  // With no note there is no note section to say why an Undo failed, so it is said here.
  return now === null && state.changeError ? h("div", {}, status, h("p", { role: "alert" }, state.changeError)) : status;
}

/** Chat, at the newest request to document deployment, whichever agent it went to; Chat as it was
 *  left when the thread has none. */
function showRequest(p: Project) {
  const turn = [...threadTurns(p.id)].reverse().find((t) => t.text === REQUEST);
  if (turn) showInChat(p.id, turn.id);
  else setView("chat");
}

/** The Concierge's final reply to the newest request to document deployment, if one has come. */
export function conciergeReply(turns: Turn[], projectId: string): string | null {
  for (const turn of [...turns].reverse()) {
    if (turn.to !== projectId || turn.cook || turn.bot || turn.cancelled || turn.text !== REQUEST) continue;
    const reply = [...turn.replies].reverse().find(r => r.isFinal && !r.note && !isRoomConversation(r.text) && stripMarkers(r.text).trim());
    return reply ? stripMarkers(reply.text).trim() : null;
  }
  return null;
}

/** The name the note a person is writing for project `id` is kept under. */
const noteDraft = (id: string) => projectBox("deploy-note", id);
const loaded = new Map<string, Loaded>();
const REQUEST = "Investigate how this project ships. Write a short .yoke/deploy.md explaining the production target, release/deploy steps, how to verify what is live, and any required human action. Cite the source files you checked. Do not deploy, release, install anything or change credentials. If the process is unknown, say so rather than inventing commands.";

async function refresh(p: Project, state: Loaded) {
  reloadPreview(p);
  reloadCi(p);
  reloadAsk(p, () => void refresh(p, state));
  reloadShipping(p);
  state.loading = true;
  render();
  try {
    state.value = await call<DeployDiscovery>("deploy_inspect", { id: p.id });
    state.error = undefined;
    reloadPullCount(p.id, state.value.repository);
    state.sent = false;
  }
  catch { state.error = "Couldn't inspect this project's deployment process. Check the project's connection and GitHub sign-in, then try again."; }
  finally { state.loading = false; render(); }
}

export function deployView(p: Project): HTMLElement {
  // Each section draws as it starts to read, and a read is refused until the swarm is ready: started
  // now, they would restart each other without end. The app draws again once it is ready.
  if (swarmPreparing(p.id)) return h("main", { class: "deploy-view", "aria-label": "Ship" }, h("p", { role: "status" }, "Getting this project's swarm ready…"));
  let state = loaded.get(p.id);
  if (!state) {
    state = { loading: true, sending: false, sent: false };
    loaded.set(p.id, state);
    const current = state;
    queueMicrotask(() => void refresh(p, current));
  }
  return discoveryView(p, state, () => refresh(p, state!));
}

/** Kept separate from loading so each visible state can be exercised without a backend. */
export function discoveryView(p: Project, state: Loaded, refresh: () => void | Promise<void>): HTMLElement {
  const value = state.value;
  // As kept: from before a restart, or gone with a project that was left. A note being saved stays as it was sent.
  if (!state.saving) state.draft = settingsDraft(noteDraft(p.id));
  const reviews = knightwatchAsk(p, refresh);
  const retry = button(state.loading ? "Inspecting…" : "Refresh", refresh, "deploy-refresh");
  focusKeyed(retry, "deploy-refresh");
  retry.disabled = state.loading || state.sending;
  const ask = button(state.sending ? "Sending…" : "Ask Concierge to document deployment", () => {
    if (state.sent || state.sending || state.loading) return;
    state.sending = true;
    state.sendError = undefined;
    render();
    void sendMessage(p, REQUEST).then(ok => {
      state.sent = ok;
      if (ok) {
        used("message_sent");
        watchNote(p, state);
        showRequest(p);
      }
      else state.sendError = "The request was not sent. Open Chat to check the connection and try again.";
    }).catch(() => { state.sendError = "The request was not sent. Try again from Chat."; })
      .finally(() => {
        state.sending = false;
        // The reason shows inside the fold, so a new failure opens it even after it was closed.
        if (state.sendError) state.already = undefined;
        render();
      });
  }, "deploy-document");
  focusKeyed(ask, "deploy-document");
  ask.disabled = state.sending || state.loading;
  const showAsk = value?.needs_instructions && !state.sent;
  const reply = conciergeReply(threadTurns(p.id), p.id);
  const first = firstDeploy(p);
  // Any other warning is a read that failed, which may have hidden something shipped.
  const allRead = !!value && !state.error && value.warnings.every(w => w.startsWith("No GitHub.com origin ")) && (!value.repository || !!value.open_pulls);
  const nothingYet = !!showAsk && !reply && allRead && (first === "nothing" || first === "ready")
    && !value.methods.length && !value.open_pulls?.length && !value.knightwatch?.length;
  return h("main", { class: "deploy-view", "aria-label": "Ship" },
    nothingYet ? h("header", { class: "deploy-title" },
      emptyTab({
        title: "Nothing shipped from Yoke yet",
        says: "Ship is where your work goes out to people, such as a web page, an app or a release.",
        aside: retry,
        next: first === "nothing" ? firstRequest(p, "Make a simple web page about this project in its folder, ready to publish from Ship.") : [],
      }),
      already(state,
        h("summary", {}, "This project already ships another way"),
        h("p", {}, noAgents(p) ? "Write down how this project ships." : "Ask the Concierge to find out how and write it down here, or write it yourself."),
        noAgents(p) ? null : ask,
        state.sendError ? h("p", { role: "alert" }, state.sendError) : null,
        writeNote(p, state, refresh)),
    ) : h("header", { class: "deploy-title" },
      h("div", { class: "deploy-title-row" },
        h("h2", {}, showAsk ? `Document how the ${p.name} project ships` : `How the ${p.name} project ships`),
        retry),
      showAsk && !noAgents(p) ? ask : null,
      value?.needs_instructions && state.sent ? focusKeyed(button("View request in Chat", () => showRequest(p), "deploy-chat-link"), "deploy-chat-link") : null,
      state.sendError && value?.needs_instructions ? h("p", { role: "alert" }, state.sendError) : null,
      value?.needs_instructions ? writeNote(p, state, refresh) : null),
    sitePreview(p, value?.head_checks),
    starterCi(p),
    state.loading ? h("p", { role: "status" }, "Inspecting deployment evidence…") : null,
    state.error ? h("p", { role: "alert" }, state.error) : null,
    state.error && value ? h("p", {}, "Showing the previous inspection; it may be out of date.") : null,
    value ? h("div", {},
      ...value.warnings.map(w => h("p", { class: "deploy-warning" }, w)),
      value.methods.length ? h("ul", { class: "deploy-methods" }, ...value.methods.map(m => h("li", {}, h("div", {}, h("strong", {}, m.name), m.candidate ? h("span", { class: "deploy-candidate" }, "Candidate") : null), h("p", {}, m.evidence))))
        // Left out beside any warning: a read that failed may have held a method.
        : value.repository && !value.warnings.length ? h("p", {}, "No shipping method was identified in the recent GitHub sample.") : null,
      value.repository ? mergeQueueSection(p.id) : null,
      value.repository && value.open_pulls !== undefined ? pullRequestSection(p.id, value.repository, value.open_pulls, queuedNumbers(p.id)) : null,
      knightwatchSection(value.knightwatch ?? [], reviews),
      undoNote(p, state, refresh, value.instructions),
      value.instructions ? savedNote(p, value.instructions, state, refresh) : null,
    ) : null,
    reply ? h("section", { class: "deploy-note deploy-reply", "aria-label": "Concierge's reply" },
      h("h3", {}, "Concierge's reply"),
      h("p", {}, "Its final answer in Chat to the request to document deployment."),
      noteBody(p, reply, "reply")) : null,
    shippingSection(p),
  );
}
