import { ago } from "../agoLogic";
import { call, render } from "../app";
import { spelled } from "../spelledName";
import { focusKeyed, h } from "../dom";

export interface OpenPull {
  number: number;
  title: string;
  author: string | null;
  created_at: string;
}

type Sort = "newest" | "oldest" | "author";
const periods = { 7: "Last 7 days", 30: "Last 30 days", 90: "Last 90 days" } as const;
type Days = keyof typeof periods;
type State = {
  repository: string;
  sort: Sort;
  author: string;
  days: Days;
  request: number;
  count?: number | null;
};
const projects = new Map<string, State>();

async function readCount(id: string, state: State) {
  const request = ++state.request;
  const since = new Date(Date.now() - state.days * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z");
  state.count = undefined;
  const count = await call<number | null>("deploy_merged_count", { id, repository: state.repository, since })
    .catch(() => null);
  if (projects.get(id) !== state || request !== state.request) return;
  state.count = count;
  render();
}

export function reloadPullCount(id: string, repository: string | null) {
  const state = projects.get(id);
  if (state && repository === state.repository) void readCount(id, state);
}

function select(
  key: string, label: string, options: [string, string][], current: string, change: (value: string) => void,
) {
  const input = focusKeyed(h("select", { "aria-label": label }), `deploy-pulls-${key}`);
  for (const [value, name] of options) input.append(h("option", { value }, name));
  input.value = current;
  input.addEventListener("change", () => change(input.value));
  return h("label", {}, h("span", {}, label), input);
}

function pullRow(repo: string, pull: OpenPull, now: number) {
  const url = `https://github.com/${repo}/pull/${pull.number}`;
  const link = focusKeyed(h("a", { href: url }, `#${pull.number} ${pull.title}`), `deploy-pull:${pull.number}`);
  link.addEventListener("click", e => {
    e.preventDefault();
    void call("open_url", { url }).catch(() => {});
  });
  const created = Date.parse(pull.created_at);
  return h("li", { "data-pull": String(pull.number) }, link,
    h("span", { class: "deploy-pull-meta" }, pull.author ? `@${spelled(pull.author)}` : "Unknown author",
      Number.isFinite(created) ? h("time", { datetime: pull.created_at }, ago(now - created)) : null));
}

/** `queued`: those in the merge queue, which its own list above has. */
export function pullRequestSection(id: string, repo: string, open: OpenPull[] | null, queued: ReadonlySet<number> = new Set()): HTMLElement {
  const pulls = open && open.filter(p => !queued.has(p.number));
  let state = projects.get(id);
  if (!state || state.repository !== repo) {
    state = { repository: repo, days: 30, sort: "newest", author: "", request: 0 };
    projects.set(id, state);
    const initial = state;
    queueMicrotask(() => void readCount(id, initial));
  }
  const current = state;
  const authors = [...new Set((pulls ?? []).flatMap(p => p.author ? [p.author] : []))].sort((a, b) => a.localeCompare(b));
  if (current.author && !authors.includes(current.author)) authors.push(current.author);
  const newest = (a: OpenPull, b: OpenPull) => b.created_at.localeCompare(a.created_at) || b.number - a.number;
  const byAuthor = (a: OpenPull, b: OpenPull) => {
    if (a.author && b.author) return a.author.localeCompare(b.author) || newest(a, b);
    return Number(!a.author) - Number(!b.author) || newest(a, b);
  };
  const visible = (pulls ?? []).filter(p => !current.author || p.author === current.author)
    .sort(current.sort === "author" ? byAuthor : current.sort === "oldest" ? (a, b) => newest(b, a) : newest);
  const now = Date.now();
  return h("section", { class: "deploy-pulls", "aria-label": "Open pull requests" },
    h("h3", {}, queued.size ? "Open pull requests, not in the queue" : "Open pull requests"),
    h("div", { class: "deploy-pull-controls" },
      pulls?.length ? select("sort", "Sort by", [["newest", "Newest first"], ["oldest", "Oldest first"], ["author", "Author A–Z"]], current.sort, value => {
        current.sort = value as Sort;
        render();
      }) : null,
      pulls?.length ? select("author", "Author", [["", "All authors"], ...authors.map((author): [string, string] => [author, `@${spelled(author)}`])], current.author, value => {
        current.author = value;
        render();
      }) : null,
      select("period", "Merged in", Object.entries(periods), String(current.days), value => {
        current.days = Number(value) as Days;
        void readCount(id, current);
        render();
      }),
      h("p", { class: "deploy-pull-count", role: "status" }, current.count === undefined ? "Counting merged PRs…"
        : current.count === null ? "Merged count unavailable"
        : `${current.count.toLocaleString()} ${current.count === 1 ? "PR" : "PRs"} merged`)),
    pulls === null ? h("p", {}, "Couldn't read open pull requests. Refresh to try again.")
      : visible.length ? h("ul", {}, ...visible.map(pull => pullRow(repo, pull, now)))
        : h("p", {}, current.author ? `No open pull requests from @${spelled(current.author)}.` : queued.size ? "No other open pull requests." : "No open pull requests."));
}
