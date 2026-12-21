// The Jobs dialog: a project's Marketing and Engineering jobs, each with its lead, workers and
// rules. The host and an admitted Owner edit them; everyone else in the project reads them.
import { call, showNotice, state } from "../app";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { admittedOwner, isGuestIn } from "../role";
import { browserGuest } from "../platform";
import { carry } from "../carry";
import { JOB_KEYS, JOB_NAMES, canEditJobs, choices, emptyJob, emptyRule, readJobs, ruleLine, splitNames, type Job, type JobKey, type JobsView, type Rule } from "../jobsLogic";

const message = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as UiError).message) : String(e));

/** The dialog's body for project `p`. It keeps its own drafts, so a window render doesn't lose
 *  what is typed. */
/** Each open form's unsaved jobs, by project, and those a reload carried for a form not open yet. */
const unsaved = new Map<string, Map<JobKey, Job>>();
const carried = new Map<string, Map<JobKey, Job>>();
carry("jobs", () => {
  const out = [];
  for (const from of [unsaved, carried]) for (const [project, jobs] of from) for (const [k, job] of jobs) out.push({ project, place: "jobs", key: k, text: JSON.stringify(job) });
  return out;
}, (items) => {
  for (const c of items) {
    if (!c.project) continue;
    const into = unsaved.get(c.project) ?? carried.get(c.project) ?? new Map<JobKey, Job>();
    if (!unsaved.has(c.project)) carried.set(c.project, into);
    into.set(c.key as JobKey, JSON.parse(c.text) as Job);
  }
});

export function jobsForm(p: Project): HTMLElement {
  const guest = isGuestIn(p.id);
  const edits = canEditJobs(guest, !browserGuest && !!admittedOwner(p.id));
  const root = h("div", { class: "jobs-form" }, h("p", { class: "help" }, "Loading…"));
  let view: JobsView = { jobs: {}, changes: {} };
  const drafts = new Map<JobKey, Job>();
  unsaved.set(p.id, drafts);
  const notes = new Map<JobKey, string>();
  const undoable = new Set<JobKey>();

  const agents = () => {
    const st = state.status.get(p.id);
    return st && typeof st === "object" && "agents" in st ? st.agents.map((a) => ({ name: a.name, role: a.role })) : [];
  };

  const load = async () => {
    try {
      view = readJobs(await call("jobs_list", { id: p.id }));
      drafts.clear();
      for (const [k, job] of carried.get(p.id) ?? []) drafts.set(k, job);
      carried.delete(p.id);
      draw();
    } catch (e) {
      const why = message(e);
      const startOver = !guest ? button("Start over", () => void startAgain(), "btn") : null;
      root.replaceChildren(h("p", { class: "help", role: "alert" }, `Couldn't read the jobs: ${why}`), ...(startOver ? [h("div", { class: "row" }, startOver)] : []));
    }
  };

  const startAgain = async () => {
    try {
      await call("jobs_start_over");
      await load();
    } catch (e) {
      root.replaceChildren(h("p", { class: "help", role: "alert" }, `Couldn't start over: ${message(e)}`));
    }
  };

  const draftOf = (k: JobKey): Job => {
    let d = drafts.get(k);
    if (!d) {
      d = structuredClone(view.jobs[k] ?? emptyJob());
      d.workers ??= [];
      d.rules ??= [];
      drafts.set(k, d);
    }
    return d;
  };

  const save = async (k: JobKey, undo = false) => {
    notes.set(k, undo ? "Undoing…" : "Saving…");
    draw();
    try {
      const after = undo ? null : draftOf(k);
      const expect = view.changes[k] ?? 0;
      view = readJobs(await call("jobs_set", { id: p.id, job: k, after, expect }));
      drafts.delete(k);
      // A save that changed nothing isn't logged, so Undo would take back an earlier change.
      const changed = (view.changes[k] ?? 0) > expect;
      notes.set(k, undo ? "Put back as it was." : changed ? "Saved." : "Nothing changed.");
      if (undo || !changed) undoable.delete(k);
      else undoable.add(k);
      if (changed) showNotice(undo ? `Undid the last change to ${JOB_NAMES[k]}.` : `Saved ${JOB_NAMES[k]}.`);
    } catch (e) {
      notes.set(k, `Couldn't save: ${message(e)}`);
      // Someone else changed it: show theirs, not this window's guess.
      if (/changed this job since/.test(message(e))) {
        view = readJobs(await call("jobs_list", { id: p.id }).catch(() => view));
        drafts.delete(k);
      }
    }
    draw();
  };

  const ruleFields = (rules: Rule[], i: number): HTMLElement => {
    const r = rules[i];
    const label = `Rule ${i + 1}`;
    const text = h("textarea", { rows: "2", "aria-label": `${label} words`, placeholder: "Only the Copywriter writes marketing copy. If there isn't one, hold the draft and ask the lead." });
    text.value = r.text;
    text.addEventListener("input", () => (r.text = text.value));
    const checked = h("input", { type: "checkbox" });
    checked.checked = !!r.check;
    checked.addEventListener("change", () => {
      r.check = checked.checked ? { label: "", allowed: [], fallback: "" } : undefined;
      if (!r.check) r.blocking = false;
      draw();
    });
    const parts: (Node | null)[] = [text, h("label", { class: "check" }, checked, " Check it against the project's tasks")];
    if (r.check) {
      const c = r.check;
      const field = (name: string, value: string, set: (v: string) => void, hint: string) => {
        const input = h("input", { type: "text", "aria-label": `${label} ${name}`, placeholder: hint });
        input.value = value;
        input.addEventListener("input", () => set(input.value));
        return h("label", { class: "field" }, name, input);
      };
      const blocking = h("input", { type: "checkbox" });
      blocking.checked = !!r.blocking;
      blocking.addEventListener("change", () => (r.blocking = blocking.checked));
      parts.push(
        field("Task label", c.label, (v) => (c.label = v), "copy"),
        field("Who may do it", c.allowed.join(", "), (v) => (c.allowed = splitNames(v)), "copywriter, reed"),
        field("Otherwise", c.fallback, (v) => (c.fallback = v), "Assign campaign copy to a copywriter"),
        h("label", { class: "check" }, blocking, " A confirmed break stops the work"),
      );
    }
    const move = (to: number) => () => {
      [rules[i], rules[to]] = [rules[to], rules[i]];
      draw();
    };
    const up = button("Move up", move(i - 1), "link");
    up.disabled = i === 0;
    const down = button("Move down", move(i + 1), "link");
    down.disabled = i === rules.length - 1;
    const remove = button("Remove", () => (rules.splice(i, 1), draw()), "link");
    parts.push(h("div", { class: "row" }, up, down, remove));
    return h("fieldset", { class: "job-rule" }, h("legend", {}, label), ...parts);
  };

  const editor = (k: JobKey): HTMLElement => {
    const d = draftOf(k);
    const on = h("input", { type: "checkbox" });
    on.checked = d.on;
    on.addEventListener("change", () => ((d.on = on.checked), draw()));
    const parts: (Node | null)[] = [h("label", { class: "check" }, on, ` Turn on ${JOB_NAMES[k]}`)];
    // An agent kept in the job stays shown even when it isn't in the project's list now (retired,
    // or the list not read yet), so the form shows everything Save keeps.
    const listed = choices(agents(), { ...view, jobs: { ...view.jobs, ...Object.fromEntries(drafts) } }, k);
    const kept = [d.lead, ...(d.workers ?? [])].filter((n): n is string => !!n && !listed.includes(n));
    const pick = [...listed, ...kept];
    const shown = (n: string) => (kept.includes(n) ? `${n} (not in this project now)` : n);
    if (d.on) {
      const lead = h("select", { "aria-label": `${JOB_NAMES[k]} lead` }, h("option", { value: "" }, "No lead yet"), ...pick.map((n) => h("option", { value: n }, shown(n))));
      lead.value = d.lead ?? "";
      lead.addEventListener("change", () => {
        d.lead = lead.value || undefined;
        d.workers = (d.workers ?? []).filter((w) => w !== d.lead);
        draw();
      });
      const workers = pick.filter((n) => n !== d.lead).map((n) => {
        const box = h("input", { type: "checkbox" });
        box.checked = (d.workers ?? []).includes(n);
        box.addEventListener("change", () => (d.workers = box.checked ? [...(d.workers ?? []), n] : (d.workers ?? []).filter((w) => w !== n)));
        return h("label", { class: "check" }, box, ` ${shown(n)}`);
      });
      const rules = d.rules ?? (d.rules = []);
      parts.push(
        h("label", { class: "field" }, "Lead", lead),
        h("div", { class: "field" }, "Workers", ...(workers.length ? workers : [h("p", { class: "help" }, "No other agents to add.")])),
        h("h4", {}, `Rules${d.version ? `, version ${d.version}` : ""}`),
        ...rules.map((_, i) => ruleFields(rules, i)),
        h("div", { class: "row" }, button("Add rule", () => (rules.push(emptyRule()), draw()), "link")),
      );
    }
    const saveBtn = button("Save", () => void save(k), "btn primary");
    const undo = undoable.has(k) ? button("Undo", () => void save(k, true), "link") : null;
    parts.push(h("div", { class: "row" }, saveBtn, undo), h("p", { class: "hire-status", role: "status" }, notes.get(k) ?? ""));
    return h("section", { class: "job", "data-job": k }, h("h3", {}, JOB_NAMES[k]), ...parts);
  };

  const reader = (k: JobKey): HTMLElement => {
    const j = view.jobs[k];
    const lines: Node[] = !j?.on
      ? [h("p", { class: "help" }, "Not turned on.")]
      : [
          h("p", {}, `Lead: ${j.lead ?? "none yet"}${j.workers?.length ? ` · Workers: ${j.workers.join(", ")}` : ""}`),
          j.rules?.length
            ? h("ol", { class: "job-rules" }, ...j.rules.map((r) => h("li", {}, ruleLine(r))))
            : h("p", { class: "help" }, "No rules yet."),
        ];
    return h("section", { class: "job", "data-job": k }, h("h3", {}, `${JOB_NAMES[k]}${j?.on && j.version ? `, rules version ${j.version}` : ""}`), ...lines);
  };

  const draw = () => {
    const lead = edits
      ? "Pick an agent to lead each job, the agents who work in it, and the rules they work by. Only you and the project's Owners can change them."
      : "Only the project's host and Owners can change these.";
    root.replaceChildren(h("p", { class: "help" }, lead), ...JOB_KEYS.map((k) => (edits ? editor(k) : reader(k))));
  };

  void load();
  return root;
}
