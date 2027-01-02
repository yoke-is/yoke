// One question above the window: are the agents recorded under another account that goes by the
// signed-in person's name, or while nobody was signed in, theirs? The core marks those agents (`ask`, `earlier_accounts` in
// src-tauri/src/owners.rs) and keeps the answer, so each account is asked about once. With only one
// person ever signed in on this Mac it asks nothing about the latter (src/assumedOwners.ts lists them). Until a yes
// Yoke never moves them. One account at a time, and the last answer stays with its Undo until OK.
import { call, refreshProject, render, state } from "../app";
import { agentName } from "../agentLogic";
import { agents } from "../agents";
import { button, focusKeyed, h } from "../dom";
import { isRemote, type UiError } from "../logic";

interface Question {
  me: string;
  was: string;
  account: string;
  names: string[];
  /** How many of them are Concierges, and how many others run on Claude on this Mac. */
  concierges: number;
  movable: number;
}

const NAMED = 3;
/** Starts what stands for an account for agents added while nobody was signed in (THIS_MAC in owners.rs). */
const THIS_MAC = "this-mac:";
const keyOf = (q: Pick<Question, "me" | "was">) => `${q.me} ${q.was}`;
/** Answered in this window: hidden before every project's status is read again. */
const answered = new Set<string>();
let saving: string | null = null;
let problem: { key: string; text: string } | null = null;
let last: { q: Question; yours: boolean } | null = null;
/** The account whose yes was just taken back. */
let undone: string | null = null;

/** The accounts to ask about, in the order their agents are listed. */
function questions(): Question[] {
  const found = new Map<string, Question>();
  // Projects that share a swarm each list its agents.
  const seen = new Set<string>();
  for (const p of state.projects) {
    const st = state.status.get(p.id);
    if (!st || typeof st !== "object" || !("agents" in st)) continue;
    for (const a of st.agents) {
      const { ask: me, user_id: was, name } = { ...a.owner, user_id: a.owner?.ask_as ?? a.owner?.user_id };
      if (!me || !was || answered.has(keyOf({ me, was }))) continue;
      const one = `${st.kitchen_id}/${a.name}`;
      if (seen.has(one)) continue;
      seen.add(one);
      const q = found.get(keyOf({ me, was })) ?? { me, was, account: name!.trim(), names: [], concierges: 0, movable: 0 };
      q.names.push(agentName(p, a, agents.aliases[p.id]));
      if (a.role === "sous") q.concierges++;
      else if ((a.backend ?? "claude") === "claude" && !isRemote(p.kitchen.host)) q.movable++;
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

/** What a yes lets happen, a sentence without its full stop; null when it is only Concierges, which
 *  never move and have no autonomy of their own. The mover leaves out agents not on
 *  Claude (`classify` in src-tauri/src/limit_move.rs) or on another Mac (limit_move/remote.rs). */
function gains(q: Question, then = ""): string | null {
  const rest = q.names.length - q.concierges;
  if (!rest) return null;
  const it = q.names.length === 1;
  const autonomy = `ou can${q.movable ? "" : then} change ${it ? "its" : "their"} autonomy`;
  const who = q.movable < rest ? "the Claude agents on this Mac off a full account" : `${it ? "it" : "them"} off a full Claude account`;
  const both = q.movable ? `Yoke can${then} move ${who}, and y${autonomy}` : `Y${autonomy}`;
  return both + (q.concierges ? `; the Concierge${q.concierges > 1 ? "s stay as they are" : " stays as it is"}` : "");
}

async function answer(q: Question, yours: boolean | null): Promise<void> {
  if (saving) return;
  const key = keyOf(q);
  saving = key;
  problem = null;
  render();
  try {
    await call("agent_owner_claim", { me: q.me, was: q.was, yours });
    undone = yours === null && last?.yours ? key : null;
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
        ? `${listed(done.q.names)} ${one(done.q.names) ? "counts" : "count"} as yours now.${gains(done.q) ? ` ${gains(done.q)}.` : ""}`
        : `${listed(done.q.names)} ${one(done.q.names) ? "stays" : "stay"} as ${one(done.q.names) ? "it is" : "they are"}. Yoke won't ask about ${one(done.q.names) ? "it" : "them"} again.`),
      h("div", { class: "limit-moved-actions" },
        press("Undo", "owner-ask-undo", () => void answer(done.q, null)),
        press("OK", "owner-ask-ok", () => { last = null; render(); })),
    ) : null,
    done ? why(keyOf(done.q)) : null,
    q ? h("div", { class: "limit-moved" },
      h("span", {},
        h("strong", {}, one(q.names) ? "Is this agent yours?" : `Are these ${q.names.length} agents yours?`),
        ` ${listed(q.names)} ${one(q.names) ? "was" : "were"} added ${q.was.startsWith(THIS_MAC) ? `here while nobody was signed in to Yoke. Yoke can't tell who added ${one(q.names) ? "it" : "them"}, because more than one person may use this Mac` : `under another Yoke account named “${q.account}”`}. If that was you, say yes${gains(q) ? `. ${gains(q, " then")}` : ` and ${one(q.names) ? "it counts" : "they count"} as yours`}. If not, ${one(q.names) ? "it stays" : "they stay"} where ${one(q.names) ? "it is" : "they are"}. Your answer covers all ${q.was.startsWith(THIS_MAC) ? "agents added that way so far" : "of that account's agents"}, in every project.`,
        // The level is the agent's, whoever it counts as (`agent_autonomy.rs`), so Undo leaves it.
        undone === keyOf(q) && q.concierges < q.names.length ? " Any autonomy level you set meanwhile stays." : ""),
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
  saving = problem = last = undone = null;
}
