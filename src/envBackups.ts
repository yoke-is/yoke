// Settings > 1Password, once a vault is chosen: each project's .env files, their backup state,
// Back up and Restore. A first backup can be undone (archived in 1Password) after a confirm
// naming it; a restore can be undone while the file still holds what was restored; restoring
// over a file here, and deleting the copy a restore kept, ask first.
import { state } from "./app";
import { canBackUp, canRestore, outcomeText, restoreReplaces, restoreText, rowText, type BackedUp, type EnvList, type Restored } from "./envBackupsLogic";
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

/** What a note's button does. */
type Action =
  | { kind: "undo_backup"; path: string; item: string; version: number }
  | { kind: "undo_restore"; path: string; sha256: string; replaced: boolean; excluded: string[] }
  | { kind: "delete_replaced"; path: string };

/** What the confirm under a project is asking. */
type Asking =
  | { kind: "undo_backup"; action: Extract<Action, { kind: "undo_backup" }> }
  | { kind: "restore_over"; path: string }
  | { kind: "delete_replaced"; action: Extract<Action, { kind: "delete_replaced" }> };

interface Note {
  text: string;
  action: Action | null;
  /** The line that marks the notes under it as an earlier vault's. */
  divider?: true;
}

interface ProjectState {
  list: EnvList | null;
  error: string;
  busy: string;
  /** Newest first, kept for the session so an earlier action's Undo isn't lost. */
  notes: Note[];
  asking: Asking | null;
}

/** The section, and what to call when the chosen account or vault changes. */
export type EnvSection = HTMLElement & { vaultChanged(from: string | null): void };

export function envBackupsSection(call: Call): EnvSection {
  const el = h("div", { class: "env-backups" });
  // Bumped when the chosen vault changes: an answer about the earlier vault is dropped.
  let vault = 0;
  const projects = new Map<string, ProjectState>();
  const of = (id: string): ProjectState => {
    let s = projects.get(id);
    if (!s) projects.set(id, (s = { list: null, error: "", busy: "", notes: [], asking: null }));
    return s;
  };

  async function work(p: Project, busy: string, act: () => Promise<void>) {
    const s = of(p.id);
    const v = vault;
    s.busy = busy;
    s.error = "";
    s.asking = null;
    draw();
    try {
      await act();
    } catch (e) {
      s.error = v === vault ? msg(e) : `In the earlier vault: ${msg(e)}`;
    } finally {
      s.busy = "";
      draw();
    }
  }

  const refresh = async (p: Project) => {
    const s = of(p.id);
    const v = vault;
    const list = await call<EnvList>("env_list", { id: p.id }).catch(() => s.list);
    if (v === vault) s.list = list;
  };

  /** Add notes, and spend `used` (tried once, whatever came of it). */
  const note = (p: Project, added: Note[], used: Action | null = null) => {
    const s = of(p.id);
    s.notes = [...added, ...s.notes.map((n) => (used && n.action === used ? { ...n, action: null } : n))];
  };

  const check = (p: Project) =>
    work(p, "Checking…", async () => {
      const v = vault;
      const list = await call<EnvList>("env_list", { id: p.id });
      if (v === vault) of(p.id).list = list;
    });

  const backUp = (p: Project, path: string) =>
    work(p, `Backing up ${path}…`, async () => {
      const v = vault;
      try {
        const done = await call<BackedUp[]>("env_backup", { id: p.id, paths: [path] });
        // Undo archives in the chosen vault, so a backup made before a change keeps none.
        note(
          p,
          done.map((b) =>
            v === vault
              ? { text: outcomeText(b), action: b.outcome.kind === "created" ? { kind: "undo_backup", path: b.path, item: b.outcome.item, version: b.outcome.version } : null }
              : { text: `In the earlier vault: ${outcomeText(b)}`, action: null },
          ),
        );
      } finally {
        await refresh(p);
      }
    });

  const restore = (p: Project, path: string, overwrite: boolean) =>
    work(p, `Restoring ${path}…`, async () => {
      try {
        const done = await call<Restored[]>("env_restore", { id: p.id, paths: [path], overwrite });
        for (const r of done) {
          // A file showed up here since the list was read: ask before replacing it.
          if (r.outcome.kind === "differs") {
            note(p, [{ text: restoreText(r), action: null }]);
            of(p.id).asking = { kind: "restore_over", path: r.path };
            continue;
          }
          const o = r.outcome;
          note(p, [{ text: restoreText(r), action: o.kind === "restored" ? { kind: "undo_restore", path: r.path, sha256: o.sha256, replaced: o.replaced, excluded: o.excluded } : null }]);
        }
      } finally {
        await refresh(p);
      }
    });

  const run = (p: Project, a: Action) =>
    work(p, a.kind === "undo_backup" ? `Removing the backup of ${a.path}…` : a.kind === "undo_restore" ? `Undoing the restore of ${a.path}…` : `Deleting ${a.path}.yoke-replaced…`, async () => {
      if (a.kind === "undo_backup") {
        try {
          await call("env_undo_backup", { id: p.id, path: a.path, item: a.item, version: a.version });
          note(p, [{ text: `Archived the backup of ${a.path} in 1Password.`, action: null }], a);
        } catch (e) {
          note(p, [{ text: `Kept the backup of ${a.path}: ${msg(e)}`, action: null }], a);
        }
      } else if (a.kind === "undo_restore") {
        try {
          await call("env_undo_restore", { id: p.id, path: a.path, sha256: a.sha256, replaced: a.replaced, excluded: a.excluded });
          note(p, [{ text: a.replaced ? `Put the earlier ${a.path} back.` : `Removed the restored ${a.path}.`, action: null }], a);
        } catch (e) {
          // Edited since: both files stay, and the kept copy can be deleted so later restores aren't blocked.
          note(p, [{ text: `Left ${a.path} as it is: ${msg(e)}`, action: a.replaced ? { kind: "delete_replaced", path: a.path } : null }], a);
        }
      } else {
        try {
          await call("env_delete_replaced", { id: p.id, path: a.path });
          note(p, [{ text: `Deleted ${a.path}.yoke-replaced.`, action: null }], a);
        } catch (e) {
          note(p, [{ text: `Kept ${a.path}.yoke-replaced: ${msg(e)}`, action: null }], a);
        }
      }
      await refresh(p);
    });

  function projectView(p: Project): HTMLElement {
    if (p.kitchen.host !== "local") {
      return h("div", { class: "env-project" }, h("h4", {}, p.name), h("p", { class: "help" }, "Back up from the Mac that runs this project."));
    }
    const s = of(p.id);
    const ask = (a: Asking) => {
      s.asking = a;
      draw();
    };
    const actionButton = (a: Action) => {
      const b =
        a.kind === "undo_backup"
          ? btn("Undo", () => ask({ kind: "undo_backup", action: a }))
          : a.kind === "undo_restore"
            ? btn("Undo", () => void run(p, a))
            : btn("Delete the replaced copy", () => ask({ kind: "delete_replaced", action: a }));
      b.setAttribute("aria-label", a.kind === "undo_backup" ? `Undo the backup of ${a.path}` : a.kind === "undo_restore" ? `Undo the restore of ${a.path}` : `Delete ${a.path}.yoke-replaced`);
      b.disabled = !!s.busy;
      return b;
    };
    const checkBtn = btn(s.list ? "Check again" : "Check .env files", () => void check(p));
    checkBtn.disabled = !!s.busy;
    const rowButton = (label: string, aria: string, onClick: () => void) => {
      const b = btn(label, onClick);
      b.disabled = !!s.busy;
      b.setAttribute("aria-label", aria);
      return b;
    };
    const rows = s.list
      ? s.list.rows.length
        ? h(
            "ul",
            { class: "env-rows" },
            ...s.list.rows.map((r) => {
              const up = canBackUp(r) ? rowButton("Back up", `Back up ${r.path}`, () => void backUp(p, r.path)) : null;
              const down = canRestore(r) ? rowButton("Restore", `Restore ${r.path}`, () => (restoreReplaces(r) ? ask({ kind: "restore_over", path: r.path }) : void restore(p, r.path, false))) : null;
              return h("li", { "data-path": r.path }, h("code", {}, r.path), " ", h("span", { class: "env-state" }, rowText(r, s.list!.git)), up ? " " : null, up, down ? " " : null, down);
            }),
          )
        : h("p", { class: "help" }, "No .env files here, and none backed up.")
      : null;
    const notes = s.notes.map((n) => h("p", { class: "notice" }, n.text, n.action ? " " : null, n.action ? actionButton(n.action) : null));
    const cancel = btn("Cancel", () => {
      s.asking = null;
      draw();
    });
    const a = s.asking;
    const asking = !a
      ? null
      : a.kind === "undo_backup"
        ? h(
            "div",
            { class: "notice", role: "group", "aria-label": `Remove the backup of ${a.action.path}` },
            h("p", {}, `Archive the backup of ${a.action.path} in 1Password? Yoke does it only if no one has changed that item since.`),
            btn(`Archive the backup of ${a.action.path}`, () => void run(p, a.action), "danger"),
            " ",
            cancel,
          )
        : a.kind === "restore_over"
          ? h(
              "div",
              { class: "notice", role: "group", "aria-label": `Restore ${a.path} over the file here` },
              h("p", {}, `Restore ${a.path} from 1Password over the file here? The file here is kept as ${a.path}.yoke-replaced, and Undo puts it back.`),
              btn(`Restore over ${a.path}`, () => void restore(p, a.path, true), "danger"),
              " ",
              cancel,
            )
          : h(
              "div",
              { class: "notice", role: "group", "aria-label": `Delete ${a.action.path}.yoke-replaced` },
              h("p", {}, `Delete ${a.action.path}.yoke-replaced? It's the file an earlier restore replaced, and deleting it can't be undone.`),
              // The note's own action, so the note's button is spent once this runs.
              btn(`Delete ${a.action.path}.yoke-replaced`, () => void run(p, a.action), "danger"),
              " ",
              cancel,
            );
    return h(
      "div",
      { class: "env-project" },
      h("h4", {}, p.name),
      h("div", { class: "row" }, checkBtn, s.busy ? h("span", { class: "help", "aria-live": "polite" }, ` ${s.busy} Approve the request in 1Password, if it asks.`) : null),
      s.error ? h("p", { class: "notice" }, s.error) : null,
      rows,
      asking,
      ...notes,
    );
  }

  function draw() {
    const all = state.projects;
    el.replaceChildren(h("h3", { class: "env-title" }, "Projects' .env files"), ...(all.length ? all.map(projectView) : [h("p", { class: "help" }, "No projects yet.")]));
  }

  /** Rows and backups' Undo belong to the earlier vault; a restore's Undo is on this Mac only. */
  function vaultChanged(from: string | null) {
    vault++;
    for (const s of projects.values()) {
      s.list = null;
      s.error = "";
      s.asking = null;
      const earlier = s.notes.filter((n) => !n.divider).map((n) => (n.action?.kind === "undo_backup" ? { ...n, action: null } : n));
      // The notes stay as history, marked as the earlier vaults'.
      // After more than one change, the notes may be about any of the earlier vaults.
      const text = vault > 1 || !from ? "The vault changed. The notes below are about earlier vaults." : `The vault changed. The notes below are about ${from}.`;
      s.notes = earlier.length ? [{ text, action: null, divider: true }, ...earlier] : earlier;
    }
    draw();
  }

  draw();
  return Object.assign(el, { vaultChanged });
}
