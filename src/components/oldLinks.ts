// After a shared project moves to the live server, the old room's secret links still let people
// in there, and on into the project for 30 days. Share lists them, each with Revoke. The core
// reads and revokes them on the old room's relay (`Rooms::old_links` in rooms.rs).

import { call, render } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { roleLabel } from "../directoryLogic";

export interface OldLink {
  id: string;
  role: string;
  created?: number | null;
}

/** Project id → its old links once read; null while a read failed. */
const lists = new Map<string, OldLink[] | null>();
const reading = new Set<string>();
const revoking = new Set<string>();
const notes = new Map<string, string>();

const said = (e: unknown, otherwise: string) => (e as UiError | null)?.message || otherwise;

async function read(id: string) {
  if (reading.has(id)) return;
  reading.add(id);
  try {
    lists.set(id, (await call<OldLink[]>("room_old_links", { id })) ?? []);
  } catch (e) {
    // A list already on screen stays, with what a revoke said; only a first read fails visibly.
    if (!lists.get(id)) {
      lists.set(id, null);
      notes.set(id, said(e, "Couldn't read the old links."));
    }
  } finally {
    reading.delete(id);
  }
  render();
}

async function revoke(p: Project, link: OldLink) {
  const key = `${p.id} ${link.id}`;
  if (revoking.has(key)) return;
  revoking.add(key);
  notes.delete(p.id);
  render();
  try {
    await call("room_old_link_revoke", { id: p.id, link: link.id });
    notes.set(p.id, `Revoked the old ${roleLabel(link.role)} link.`);
  } catch (e) {
    notes.set(p.id, said(e, "Couldn't revoke that link."));
  } finally {
    revoking.delete(key);
    // What the old room holds now, whether or not this one went; the list stays meanwhile.
    void read(p.id);
  }
}

const day = (at?: number | null) => (at ? new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : null);

/** Share's list of a moved project's old secret links, each with Revoke; nothing once none is left. */
export function oldLinks(p: Project): HTMLElement | null {
  if (!lists.has(p.id) && !reading.has(p.id)) void read(p.id);
  const list = lists.get(p.id);
  const note = notes.get(p.id);
  if (list === undefined) return null;
  if (list === null) return h("div", { class: "room-note", role: "alert" }, note ?? "Couldn't read the old links.", " ", button("Try again", () => (lists.delete(p.id), notes.delete(p.id), void read(p.id)), "link"));
  if (!list.length) return note ? h("div", { class: "room-note", role: "status" }, note) : null;
  return h(
    "div",
    { class: "room-note old-links" },
    h("p", {}, "Secret links you sent before sharing moved still let people in through the test server. Revoke any you no longer want used."),
    ...list.map((l) => {
      const busy = revoking.has(`${p.id} ${l.id}`);
      const go = withContext(button(busy ? "Revoking…" : "Revoke", () => void revoke(p, l), "link"), controlContext(`Stop the old ${roleLabel(l.role)} secret link from letting anyone in`, p));
      (go as HTMLButtonElement).disabled = busy;
      return h("div", { class: "share-person" }, h("span", { class: "share-person-name" }, `${roleLabel(l.role)} link`), day(l.created) ? h("span", { class: "share-person-role" }, `made ${day(l.created)}`) : null, go);
    }),
    note ? h("p", { role: "status" }, note) : null,
  );
}

/** Forget what was read (tests). */
export function forgetOldLinks() {
  lists.clear();
  reading.clear();
  revoking.clear();
  notes.clear();
}
