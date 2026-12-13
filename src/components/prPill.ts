// Shared PR control, extracted from the task panel's reference renderer.
import { GitMerge, GitPullRequest, GitPullRequestClosed } from "lucide";
import { h, type Child } from "../dom";
import { prReferences, type PrRun } from "../prReferenceLogic";
import { icon } from "./icons";
import "./prPill.css";

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
const invokeApp: Invoke = async (cmd, args) => (await import("../app")).call(cmd, args);

type Info = { url: string; repo: string; state: "open" | "merged" | "closed" };
const caches = new WeakMap<Invoke, Map<string, { at: number; value: Promise<Info | null> }>>();
/** Failed reads are shared briefly too; a redraw must not hammer an unavailable service. */
function read(project: string | null, repo: string | null, number: number, invoke: Invoke): Promise<Info | null> {
  let pending = caches.get(invoke);
  if (!pending) { pending = new Map(); caches.set(invoke, pending); }
  const key = JSON.stringify([project, repo, number]);
  const old = pending.get(key);
  if (old && Date.now() - old.at < 60_000) return old.value;
  const value = invoke<Info>("pull_request", { id: project, repo, number }).catch(() => null);
  pending.set(key, { at: Date.now(), value });
  return value;
}

export function prPill(ref: Extract<PrRun, { kind: "pr" }>, project: string | null, invoke: Invoke = invokeApp): HTMLElement {
  let url = ref.url ?? (ref.repo?.includes("/") ? `https://github.com/${ref.repo}/pull/${ref.number}` : null);
  const status = h("span", { class: "pr-state" }, " · …");
  const glyph = icon(GitPullRequest, 12);
  const pill = h("button", { type: "button", role: "link", class: "chip task-reference pr-pill", title: "Reading pull request state" }, glyph, h("span", { class: "pr-label" }, ref.text), status);
  if (url) pill.dataset.href = url;
  pill.disabled = !url;
  pill.addEventListener("pointerdown", e => e.stopPropagation());
  pill.addEventListener("click", e => {
    e.stopPropagation();
    if (url) void invoke("open_url", { url }).catch(err => console.error("open PR", err));
  });
  void read(project, ref.repo, ref.number, invoke).then(info => {
    if (info) {
      url = ref.url ?? info.url;
      pill.dataset.href = url;
      pill.dataset.state = info.state;
      pill.disabled = false;
      status.textContent = ` · ${info.state}`;
      glyph.replaceWith(icon(info.state === "merged" ? GitMerge : info.state === "closed" ? GitPullRequestClosed : GitPullRequest, 12));
      pill.title = `${info.repo}#${ref.number} · ${info.state} · Open on GitHub`;
    } else {
      status.textContent = " · state unavailable";
      pill.title = url ? `Open ${url} · state unavailable` : "Pull request repository unavailable";
    }
  });
  return pill;
}

/** Code and existing links are excluded by the caller's Markdown traversal. */
export function prText<T extends Child>(text: string, project: string | null, decorate: (text: string) => T[], invoke?: Invoke, prContext?: boolean): (T | HTMLElement)[];
export function prText(text: string, project: string | null): (string | HTMLElement)[];
export function prText(text: string, project: string | null, decorate: (text: string) => Child[] = t => [t], invoke: Invoke = invokeApp, prContext = false): Child[] {
  return prReferences(text, prContext).flatMap(ref => ref.kind === "pr" ? [prPill(ref, project, invoke)] : decorate(ref.text));
}
