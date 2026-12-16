import "../deploy.css";
import { call, render, setView } from "../app";
import { sendMessage } from "../chat";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { reloadPreview, sitePreview, type HeadChecks } from "./sitePreview";
import { reloadCi, starterCi } from "./starterCi";
import { COST } from "../knightwatchSettings";
import { knightwatchAsk, reloadAsk, type Ask, type Pull } from "./knightwatchAsk";

export interface DeployDiscovery {
  repository: string | null;
  methods: { name: string; evidence: string; candidate: boolean }[];
  instructions: string | null;
  warnings: string[];
  needs_instructions: boolean;
  knightwatch?: KnightwatchReview[];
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
  const go = !busy && !current && ask.mode !== "off" && ask.setup?.ready
    ? button(sending ? "Asking…" : saved || pull.review === "failed" ? "Review again" : "Review now", () => ask.review(pull.number), "deploy-kw-review") : null;
  if (go) { go.disabled = ask.asking !== null; go.setAttribute("aria-label", `${go.textContent} PR #${pull.number}`); }
  return h("li", { "data-pr": String(pull.number) },
    rowHead(pull.number, state, pull.title, go),
    ...(pull.review === "running" ? [h("p", { role: "status" }, "Reviewing on this Mac. This usually takes a few minutes.")]
      : pull.review === "pending" ? [h("p", { role: "status" }, ask.setup && !ask.setup.ready ? "Starts once setup is done." : "Waiting for its turn. Reviews run one at a time.")]
      : pull.review === "failed" && !current ? [h("p", {}, "The last review of this commit didn't finish, so there is no verdict.")]
      : saved ? verdict(saved) : [h("p", {}, `No saved review was found. The pull request is at ${short(pull.head)}.`)]));
}

function askNotes(ask: Ask): (HTMLElement | null)[] {
  const error = ask.error ? h("p", { role: "alert" }, ask.error) : null;
  if (ask.mode === "off") return [h("p", {}, "Knightwatch is off for this project. Turn it on in Settings to ask for a review."), error];
  if (!ask.pulls) return [error];
  const setup = ask.setup;
  const install = button(ask.installing ? "Installing…" : "Install Knightwatch", ask.install, "deploy-kw-install");
  install.disabled = ask.installing;
  return [
    h("p", {}, `${ask.mode === "automatic" ? "New commits are reviewed on their own." : "Reviews run only when you ask."} ${COST} Nothing is posted to GitHub.`),
    setup && !setup.ready ? h("div", { class: "deploy-warning" }, h("strong", {}, "Setup needed"), h("ul", {}, ...setup.missing.map(m => h("li", {}, m))), setup.installed ? null : install) : null,
    !setup && !error ? h("p", { role: "status" }, "Checking setup…") : null,
    error,
    ask.pulls.length ? null : h("p", {}, "No open pull requests."),
  ];
}
type Loaded = { value?: DeployDiscovery; error?: string; loading: boolean; sending: boolean; sent: boolean; sendError?: string };
const loaded = new Map<string, Loaded>();
const REQUEST = "Investigate how this project ships. Write a short .yoke/deploy.md explaining the production target, release/deploy steps, how to verify what is live, and any required human action. Cite the source files you checked. Do not deploy, release, install anything or change credentials. If the process is unknown, say so rather than inventing commands.";

async function refresh(p: Project, state: Loaded) {
  reloadPreview(p);
  reloadCi(p);
  reloadAsk(p, () => void refresh(p, state));
  state.loading = true;
  state.error = undefined;
  render();
  try {
    state.value = await call<DeployDiscovery>("deploy_inspect", { id: p.id });
    state.sent = false;
  }
  catch { state.error = "Couldn't inspect this project's deployment process. Check the project's connection and GitHub sign-in, then try again."; }
  finally { state.loading = false; render(); }
}

export function deployView(p: Project): HTMLElement {
  let state = loaded.get(p.id);
  if (!state) {
    state = { loading: true, sending: false, sent: false };
    loaded.set(p.id, state);
    const current = state;
    queueMicrotask(() => void refresh(p, current));
  }
  return discoveryView(p, state, () => void refresh(p, state!));
}

/** What a Candidate method is: found in recent GitHub activity, never a claim that anything is live. */
const CANDIDATE = "Seen in recent GitHub activity. It does not prove that a pull request is live; verify it.";

/** Kept separate from loading so each visible state can be exercised without a backend. */
export function discoveryView(p: Project, state: Loaded, refresh: () => void): HTMLElement {
  const value = state.value;
  const reviews = knightwatchAsk(p, refresh);
  const retry = button(state.loading ? "Inspecting…" : "Refresh", refresh, "deploy-refresh");
  retry.disabled = state.loading || state.sending;
  const ask = button(state.sending ? "Sending…" : "Ask Concierge to document deployment", () => {
    if (state.sending || state.loading) return;
    state.sending = true;
    state.sendError = undefined;
    render();
    void sendMessage(p, REQUEST).then(ok => {
      state.sent = ok;
      if (ok) setView("chat");
      else state.sendError = "The request was not sent. Open Chat to check the connection and try again.";
    }).catch(() => { state.sendError = "The request was not sent. Try again from Chat."; })
      .finally(() => { state.sending = false; render(); });
  }, "deploy-document");
  ask.disabled = state.sending || state.loading;
  const undocumented = !!value?.needs_instructions;
  // Once asked, the request lives in Chat: a small link there instead of the button.
  const asking = undocumented
    ? h("div", { class: "deploy-ask" },
      state.sent ? h("span", { class: "deploy-asked" }, "Asked the Concierge. ", button("View request in Chat", () => setView("chat"), "link deploy-view-request"), ". Press Refresh once it has written the file.") : ask,
      state.sendError ? h("p", { role: "alert" }, state.sendError) : null)
    : null;
  return h("main", { class: "deploy-view", "aria-label": "Deploy" },
    h("nav", { class: "deploy-breadcrumb", "aria-label": "Breadcrumb" }, h("span", {}, p.name), h("span", { "aria-hidden": "true" }, " › "), h("span", { "aria-current": "page" }, "Deploy")),
    h("div", { class: "deploy-title" }, h("div", {},
      h("h2", {}, undocumented ? `Document how the ${p.name} project ships` : `How the ${p.name} project ships`),
      value?.repository ? h("p", {}, value.repository) : null), retry),
    asking,
    sitePreview(p, value?.head_checks),
    starterCi(p),
    state.loading ? h("p", { role: "status" }, "Inspecting deployment evidence…") : null,
    state.error ? h("p", { role: "alert" }, state.error) : null,
    state.error && value ? h("p", {}, "Showing the previous inspection; it may be out of date.") : null,
    value ? h("div", {},
      ...value.warnings.map(w => h("p", { class: "deploy-warning" }, w)),
      value.methods.some(m => m.candidate) ? h("p", { class: "deploy-none" }, "Candidates come from recent GitHub activity and aren't proven to be live.") : null,
      value.methods.length ? h("ul", { class: "deploy-methods" }, ...value.methods.map(m => h("li", {}, h("div", {}, h("strong", {}, m.name), m.candidate ? h("span", { class: "deploy-candidate", title: CANDIDATE }, "Candidate") : null), h("p", {}, m.evidence)))) : h("p", { class: "deploy-none" }, "No shipping method was identified in the recent GitHub sample."),
      knightwatchSection(value.knightwatch ?? [], reviews),
      value.instructions ? h("section", { class: "deploy-note" }, h("h3", {}, "Project deployment note"), h("p", {}, ".yoke/deploy.md · project guidance, not an executed deployment"), h("pre", {}, value.instructions)) : null,
    ) : null,
  );
}
