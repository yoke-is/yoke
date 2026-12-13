// Settings > 1Password, once a vault is chosen: each project's .env files, their backup state,
// and Back up. A first backup can be undone (archived in 1Password) after a confirm naming it.
import { state } from "./app";
import { canBackUp, outcomeText, rowText, type BackedUp, type EnvList } from "./envBackupsLogic";
import type { Project } from "./logic";
import type { Call } from "./settings";

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: (Node | string | null)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of kids) if (c) el.append(c);
  return el;
}

function btn(label: string, onClick: () => void, cls = ""): HTMLButtonElement {
  const b = h("button", { type: "button", class: cls }, label);
  b.addEventListener("click", onClick);
  return b;
}

function msg(e: unknown): string {
  return e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
}

interface Undoable {
  path: string;
  item: string;
  version: number;
}

interface ProjectState {
  list: EnvList | null;
  error: string;
  busy: string;
  /** Newest first, kept for the session so an earlier backup's Undo isn't lost. */
  notes: { text: string; undo: Undoable | null }[];
  asking: Undoable | null;
}

export function envBackupsSection(call: Call): HTMLElement {
  const el = h("div", { class: "env-backups" });
  const projects = new Map<string, ProjectState>();
  const of = (id: string): ProjectState => {
    let s = projects.get(id);
    if (!s) projects.set(id, (s = { list: null, error: "", busy: "", notes: [], asking: null }));
    return s;
  };

  async function work(p: Project, busy: string, act: () => Promise<void>) {
    const s = of(p.id);
    s.busy = busy;
    s.error = "";
    draw();
    try {
      await act();
    } catch (e) {
      s.error = msg(e);
    } finally {
      s.busy = "";
      draw();
    }
  }

  const check = (p: Project) =>
    work(p, "Checking…", async () => {
      of(p.id).list = await call<EnvList>("env_list", { id: p.id });
    });

  const backUp = (p: Project, path: string) =>
    work(p, `Backing up ${path}…`, async () => {
      const s = of(p.id);
      try {
        const done = await call<BackedUp[]>("env_backup", { id: p.id, paths: [path] });
        const added = done.map((b) => ({ text: outcomeText(b), undo: b.outcome.kind === "created" ? { path: b.path, item: b.outcome.item, version: b.outcome.version } : null }));
        s.notes = [...added, ...s.notes];
      } finally {
        s.list = await call<EnvList>("env_list", { id: p.id }).catch(() => s.list);
      }
    });

  const undo = (p: Project, u: Undoable) =>
    work(p, `Removing the backup of ${u.path}…`, async () => {
      const s = of(p.id);
      s.asking = null;
      let text: string;
      try {
        await call("env_undo_backup", { id: p.id, path: u.path, item: u.item, version: u.version });
        text = `Archived the backup of ${u.path} in 1Password.`;
      } catch (e) {
        text = `Kept the backup of ${u.path}: ${msg(e)}`;
      }
      // Tried once: whatever came of it, that Undo is spent.
      s.notes = [{ text, undo: null }, ...s.notes.map((n) => (n.undo === u ? { ...n, undo: null } : n))];
      s.list = await call<EnvList>("env_list", { id: p.id }).catch(() => s.list);
    });

  function projectView(p: Project): HTMLElement {
    const undoButton = (u: Undoable) => {
      const b = btn("Undo", () => {
        of(p.id).asking = u;
        draw();
      });
      b.setAttribute("aria-label", `Undo the backup of ${u.path}`);
      return b;
    };
    if (p.kitchen.host !== "local") {
      return h("div", { class: "env-project" }, h("h4", {}, p.name), h("p", { class: "help" }, "Back up from the Mac that runs this project."));
    }
    const s = of(p.id);
    const checkBtn = btn(s.list ? "Check again" : "Check .env files", () => void check(p));
    checkBtn.disabled = !!s.busy;
    const rows = s.list
      ? s.list.rows.length
        ? h(
            "ul",
            { class: "env-rows" },
            ...s.list.rows.map((r) => {
              const up = canBackUp(r) ? btn("Back up", () => void backUp(p, r.path)) : null;
              if (up) {
                up.disabled = !!s.busy;
                up.setAttribute("aria-label", `Back up ${r.path}`);
              }
              return h("li", { "data-path": r.path }, h("code", {}, r.path), " ", h("span", { class: "env-state" }, rowText(r, s.list!.git)), up ? " " : null, up);
            }),
          )
        : h("p", { class: "help" }, "No .env files here, and none backed up.")
      : null;
    const notes = s.notes.map((n) =>
      h(
        "p",
        { class: "notice" },
        n.text,
        n.undo ? " " : null,
        n.undo ? undoButton(n.undo) : null,
      ),
    );
    const asking = s.asking
      ? h(
          "div",
          { class: "notice", role: "group", "aria-label": `Remove the backup of ${s.asking.path}` },
          h("p", {}, `Archive the backup of ${s.asking.path} in 1Password? Yoke does it only if no one has changed that item since.`),
          btn(`Archive the backup of ${s.asking.path}`, () => void undo(p, s.asking!), "danger"),
          " ",
          btn("Cancel", () => {
            s.asking = null;
            draw();
          }),
        )
      : null;
    return h(
      "div",
      { class: "env-project" },
      h("h4", {}, p.name),
      h("div", { class: "row" }, checkBtn, s.busy ? h("span", { class: "help", "aria-live": "polite" }, ` ${s.busy} Approve the request in 1Password, if it asks.`) : null),
      s.error ? h("p", { class: "notice" }, s.error) : null,
      rows,
      ...notes,
      asking,
    );
  }

  function draw() {
    const all = state.projects;
    el.replaceChildren(h("h3", { class: "env-title" }, "Projects' .env files"), ...(all.length ? all.map(projectView) : [h("p", { class: "help" }, "No projects yet.")]));
  }

  draw();
  return el;
}
