// A sketch sent straight to people: who can be sent one from this window, and the sending.
import { blobToBase64, PNG_URL } from "./base64";
import { chat } from "./chat";
import { dmLists, dmName, openDm, sendPictureDm } from "./dm";
import { mayWrite } from "./dmLogic";
import type { Project } from "./logic";
import { projectPeople, ringIn } from "./people";
import { isGuestIn, joinedIn } from "./role";
import { fitRoomImage } from "./roomImage";
import { connectionsRunning } from "./stopSignal";
import { toast } from "./components/toast";
import type { SketchDraft } from "./components/inlineSketch";

export interface DmPerson {
  id: string;
  name: string;
  photo?: string | null;
  /** What their colour is drawn with. */
  ring?: string;
}

/** Everyone in `p` this window can write to, by member id: the people it knows, the owner of a
 *  joined project, and there, whoever wrote in its chat or already has a conversation here. */
export function dmPeople(p: Project): DmPerson[] {
  const room = isGuestIn(p.id) ? joinedIn(p.id) : undefined;
  const found = new Map<string, DmPerson>();
  const add = (id: string | null | undefined, name: string, photo?: string | null) => {
    if (id && id !== room?.member && !found.has(id)) found.set(id, { id, name, photo, ring: ringIn(p, { id, name }) });
  };
  if (room) add(room.host_id, dmName(p.id, room.host_id ?? ""), room.host?.photo);
  for (const x of projectPeople(p)) if (!x.self) add(x.id, x.name, x.photo);
  const list = dmLists.get(p.id);
  // The host knows everyone let in; a conversation can outlast someone the host removed.
  if (room) {
    for (const c of list?.conversations ?? []) add(c.with, dmName(p.id, c.with));
    // An invited person knows the others by the ids on their messages.
    for (const e of chat.threads.get(p.id) ?? []) {
      const by = (e as { author?: { id?: string } }).author?.id;
      if (by) add(by, dmName(p.id, by));
    }
  }
  return [...found.values()].filter((x) => mayWrite(room?.access === "viewer", list, x.id));
}

/** Names as a sentence lists them: "Ada, Bo and Cy". */
export const andList = (names: readonly string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/** Send one sketch's picture to people, each in their own conversation. Pressed again after some of
 *  them failed, it goes only to those it hasn't reached. */
export function sketchSender(p: Project) {
  let last = { sketch: "", reached: new Set<string>() };
  return async (draft: SketchDraft, words: string, png: Blob, to: readonly DmPerson[]): Promise<void> => {
    const sketch = JSON.stringify([draft.scene, draft.note]);
    if (last.sketch !== sketch) last = { sketch, reached: new Set() };
    const { reached } = last;
    const picture = await fitRoomImage(PNG_URL + await blobToBase64(png));
    const failed: string[] = [];
    let why = "";
    for (const person of to) {
      if (reached.has(person.id)) continue;
      const error = connectionsRunning() ? await sendPictureDm(p.id, person.id, words, picture) : "Everything is stopped.";
      if (error === null) reached.add(person.id);
      else {
        failed.push(person.name);
        why ||= error;
      }
    }
    const went = to.filter((x) => reached.has(x.id)).map((x) => x.name);
    if (failed.length) throw new Error(`${went.length ? `On its way to ${andList(went)}. ` : ""}Couldn't send to ${andList(failed)}: ${why}`);
  };
}

/** The sketch is on its way and closed: show the one conversation it is in, or say whose. Each
 *  conversation says once it is delivered. */
export function sketchSent(p: Project, to: readonly DmPerson[]) {
  if (to.length === 1) openDm(p.id, to[0].id);
  toast(`Your sketch is on its way to ${andList(to.map((x) => x.name))} as a DM.`, { plain: true });
}
