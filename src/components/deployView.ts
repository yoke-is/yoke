import "../deploy.css";
import { call, render, setView } from "../app";
import { sendMessage } from "../chat";
import { button, h } from "../dom";
import type { Project } from "../logic";
import { reloadPreview, sitePreview, type HeadChecks } from "./sitePreview";
import { reloadCi, starterCi } from "./starterCi";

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

/** A stale verdict is for an older commit, and an unchecked one may be: either shows as that, never as its old verdict. */
export function knightwatchSection(reviews: KnightwatchReview[]): HTMLElement | null {
  if (!reviews.length) return null;
  return h("section", { class: "deploy-kw", "aria-label": "Knightwatch reviews" },
    h("h3", {}, "Knightwatch reviews"),
    h("p", {}, "Saved by the Knightwatch CLI on this project's Mac. The newest review of each pull request."),
    h("ul", {}, ...reviews.map(r => h("li", { "data-pr": String(r.pr) },
      h("div", { class: "deploy-kw-head" }, h("strong", {}, `PR #${r.pr}`),
        h("span", { class: `deploy-kw-state ${r.stale ? "stale" : r.unchecked ? "unchecked" : r.state}` }, r.stale ? "Stale" : r.unchecked ? "Unchecked" : KW_LABEL[r.state])),
      h("p", {}, r.stale && r.current_head
        ? `${KW_LABEL[r.state]} at ${short(r.reviewed_sha)}, but the pull request is now at ${short(r.current_head)}. Needs a new review.`
        : r.unchecked
          ? `${KW_LABEL[r.state]} at ${short(r.reviewed_sha)}. Couldn't check whether the pull request has moved on since.`
          : [`Reviewed ${short(r.reviewed_sha)}`, r.at].filter(Boolean).join(" · ")),
      !r.stale && r.state !== "approved" && r.probes.length ? h("div", {}, h("p", { class: "deploy-kw-probes-label" }, "Blocking probes"), h("ul", { class: "deploy-kw-probes" }, ...r.probes.map(p => h("li", {}, p)))) : null,
      !r.stale && r.state !== "approved" && !r.probes.length ? h("p", {}, r.reasons.join(" ")) : null,
    ))));
}
type Loaded = { value?: DeployDiscovery; error?: string; loading: boolean; sending: boolean; sent: boolean; sendError?: string };
const loaded = new Map<string, Loaded>();
const REQUEST = "Investigate how this project ships. Write a short .yoke/deploy.md explaining the production target, release/deploy steps, how to verify what is live, and any required human action. Cite the source files you checked. Do not deploy, release, install anything or change credentials. If the process is unknown, say so rather than inventing commands.";

async function refresh(p: Project, state: Loaded) {
  reloadPreview(p);
  reloadCi(p);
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

/** Kept separate from loading so each visible state can be exercised without a backend. */
export function discoveryView(p: Project, state: Loaded, refresh: () => void): HTMLElement {
  const value = state.value;
  const retry = button(state.loading ? "Inspecting…" : "Refresh", refresh, "deploy-refresh");
  retry.disabled = state.loading || state.sending;
  const ask = button(state.sending ? "Sending…" : state.sent ? "View request in Chat" : "Ask Concierge to document deployment", () => {
    if (state.sent) { setView("chat"); return; }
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
  return h("main", { class: "deploy-view", "aria-label": "Deploy" },
    h("div", { class: "deploy-title" }, h("div", {}, h("h2", {}, "How this project ships"), h("p", {}, value?.repository ?? p.name)), retry),
    sitePreview(p, value?.head_checks),
    starterCi(p),
    state.loading ? h("p", { role: "status" }, "Inspecting deployment evidence…") : null,
    state.error ? h("p", { role: "alert" }, state.error) : null,
    state.error && value ? h("p", {}, "Showing the previous inspection; it may be out of date.") : null,
    value ? h("div", {},
      h("p", { class: "deploy-explanation" }, "Recent GitHub evidence identifies shipping methods. It does not prove that a pull request is live. Candidates need verification."),
      ...value.warnings.map(w => h("p", { class: "deploy-warning" }, w)),
      value.methods.length ? h("ul", { class: "deploy-methods" }, ...value.methods.map(m => h("li", {}, h("div", {}, h("strong", {}, m.name), m.candidate ? h("span", { class: "deploy-candidate" }, "Candidate") : null), h("p", {}, m.evidence)))) : h("p", {}, "No shipping method was identified in the recent GitHub sample."),
      knightwatchSection(value.knightwatch ?? []),
      value.instructions ? h("section", { class: "deploy-note" }, h("h3", {}, "Project deployment note"), h("p", {}, ".yoke/deploy.md · project guidance, not an executed deployment"), h("pre", {}, value.instructions)) : null,
      value.needs_instructions ? h("section", { class: "deploy-note" }, h("h3", {}, "Document how this project ships"), h("p", {}, "The Concierge can investigate and write .yoke/deploy.md. This request does not deploy anything. Refresh after the agent reports the file is written."), ask, state.sendError ? h("p", { role: "alert" }, state.sendError) : null) : null,
    ) : null,
  );
}
