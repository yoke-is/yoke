// One question above the window: are the agents recorded under another account that goes by the
// signed-in person's name theirs? The core marks those agents (`ask`, `earlier_accounts` in
// src-tauri/src/owners.rs) and keeps the answer, so each account is asked about once. Until a yes
// Yoke never moves them. One account at a time, and the last answer stays with its Undo until OK.
import { call, refreshProject, render, state } from "../app";
import { agentName } from "../agentLogic";
import { agents } from "../agents";
import { button, focusKeyed, h } from "../dom";
import type { UiError } from "../logic";

interface Question { me: string; was: string; account: string; names: string[] }

const NAMED = 3;
const keyOf = (q: Pick<Question, "me" | "was">) => `${q.me} ${q.was}`;
/** Answered in this window: hidden before every project's status is read again. */
const answered = new Set<string>();
let saving: string | null = null;
let problem: { key: string; text: string } | null = null;
let last: { q: Question; yours: boolean } | null = null;

/** The accounts to ask about, in the order their agents are listed. */
function questions(): Question[] {
  const found = new Map<string, Question>();
  // Projects that share a swarm each list its agents.
  const seen = new Set<string>();
  for (const p of state.projects) {
    const st = state.status.get(p.id);
    if (!st || typeof st !== "object" || !("agents" in st)) continue;
    for (const a of st.agents) {
      const { ask: me, user_id: was, name } = a.owner ?? {};
      if (!me || !was || answered.has(keyOf({ me, was }))) continue;
      const one = `${st.kitchen_id}/${a.name}`;
      if (seen.has(one)) continue;
      seen.add(one);
      const q = found.get(keyOf({ me, was })) ?? { me, was, account: name!.trim(), names: [] };
      q.names.push(agentName(p, a, agents.aliases[p.id]));
      found.set(keyOf(q), q);
    }
  }
  return [...found.values()];
}

/** "Ada, Birch, Cy and 2 more" */
function listed(names: string[]): string {
  const more = names.length - NAMED;
  const parts = more > 0 ? [...names.slice(0, NAMED), `${more} more`] : names;
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
}

async function answer(q: Question, yours: boolean | null): Promise<void> {
  if (saving) return;
  const key = keyOf(q);
  saving = key;
  problem = null;
  render();
  try {
    await call("agent_owner_claim", { me: q.me, was: q.was, yours });
    if (yours === null) {
      answered.delete(key);
      last = null;
    } else {
      answered.add(key);
      last = { q, yours };
    }
  } catch (e) {
    problem = { key, text: (e as UiError | null)?.message || "Your answer wasn't saved. Try again." };
  } finally {
    saving = null;
    // The marks and whose group each agent is in come with its project's status.
    await Promise.all([...state.status.keys()].map((id) => refreshProject(id)));
    render();
  }
}

function press(label: string, key: string, go: () => void, cls = "btn"): HTMLButtonElement {
  const b = focusKeyed(button(label, go, cls), key) as HTMLButtonElement;
  b.disabled = saving !== null;
  return b;
}

export function ownerAskBar(): HTMLElement | null {
  if (state.role !== "host") return null;
  const q = questions()[0];
  if (!q && !last) return null;
  const why = (key: string) => (problem?.key === key ? h("p", { class: "limit-problem", role: "alert" }, problem.text) : null);
  const done = last;
  const one = (names: string[]) => names.length === 1;
  return h(
    "div",
    { class: "limit-bar limit-info owner-ask", role: "region", "aria-label": "Whose agents these are" },
    done ? h("div", { class: "limit-moved" },
      h("span", { role: "status" }, done.yours
        ? `${listed(done.q.names)} ${one(done.q.names) ? "counts" : "count"} as yours now. Yoke can move ${one(done.q.names) ? "it" : "them"} off a full Claude account.`
        : `${listed(done.q.names)} ${one(done.q.names) ? "stays" : "stay"} as ${one(done.q.names) ? "it is" : "they are"}. Yoke won't ask about ${one(done.q.names) ? "it" : "them"} again.`),
      h("div", { class: "limit-moved-actions" },
        press("Undo", "owner-ask-undo", () => void answer(done.q, null)),
        press("OK", "owner-ask-ok", () => { last = null; render(); })),
    ) : null,
    done ? why(keyOf(done.q)) : null,
    q ? h("div", { class: "limit-moved" },
      h("span", {},
        h("strong", {}, one(q.names) ? "Is this agent yours?" : `Are these ${q.names.length} agents yours?`),
        ` ${listed(q.names)} ${one(q.names) ? "was" : "were"} added under another Yoke account named “${q.account}”. If that was you, say yes, and Yoke can move ${one(q.names) ? "it" : "them"} off a full Claude account. If not, ${one(q.names) ? "it stays" : "they stay"} where ${one(q.names) ? "it is" : "they are"}. Your answer covers all of that account's agents, in every project.`),
      h("div", { class: "limit-moved-actions" },
        press(one(q.names) ? "Yes, it's mine" : "Yes, they're mine", "owner-ask-yes", () => void answer(q, true), "btn primary"),
        press("No", "owner-ask-no", () => void answer(q, false))),
    ) : null,
    q ? why(keyOf(q)) : null,
  );
}

/** Tests only: forget what this window answered. */
export function forgetOwnerAsk(): void {
  answered.clear();
  saving = problem = last = null;
}
