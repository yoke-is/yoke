// The signed-in person's own photo, and the Edit profile dialog the account menu opens. Clerk
// keeps the name and the photo; nothing changes, or leaves this Mac, until Save.

import { call, render } from "./app";
import { closeX } from "./components/closeX";
import { dismissible, typedIn } from "./components/dismiss";
import { toast } from "./components/toast";
import { button, focusKeyed, h } from "./dom";
import { centredSquare } from "./photoLogic";
import { avatar, picture, type Picture } from "./photos";
import { accountFailure, personEdited, rereadPerson, recordedName, signedInPerson, type Person } from "./signin";
import { stop } from "./stop";

/** The longest name Yoke shows (NAME_MAX in src-tauri/src/chat.rs). */
const NAME_MAX = 40;
/** A photo is saved as a square this many pixels wide. */
const SIDE = 512;
/** The largest file opened, in bytes: the window holds all of it in memory. */
const FILE_MAX = 50_000_000;

/** The signed-in person's photo, read once for each sign-in. */
let own: { user: string; picture: Picture } | null = null;

function ownPicture(): Picture | null {
  const user = signedInPerson()?.user_id;
  if (own?.user !== user) own = user ? { user, picture: picture(async () => call<string | null>("auth_photo", { expectedUser: user })) } : null;
  return own?.picture ?? null;
}

/** The signed-in person's photo; null without one, or until it has been read. */
export const ownPhoto = (): string | null => ownPicture()?.now() ?? null;

interface Draft {
  /** Who it opened for. */
  owner: string;
  /** The name it opened with: typed over, the new one is saved. */
  before: string;
  /** Built once, so a redraw keeps what is typed. */
  name: HTMLInputElement;
  file: HTMLInputElement;
  /** The picture to save, null to remove the one there is, undefined to leave it alone. */
  photo: string | null | undefined;
  busy: "opening" | "saving" | null;
  error: string | null;
}
let draft: Draft | null = null;

/** The name field's focus key: it is never disabled, so focus goes to it from a button that is. */
const NAME = "profile:name";

export function openProfile() {
  const p = signedInPerson();
  if (!p || draft) return;
  const name = h("input", { type: "text", maxlength: String(NAME_MAX), autocomplete: "off", spellcheck: "false" });
  const file = h("input", { type: "file", accept: "image/*", hidden: "", "aria-hidden": "true" });
  const d: Draft = { owner: p.user_id, before: recordedName(p), name, file, photo: undefined, busy: null, error: null };
  name.value = d.before;
  focusKeyed(name, NAME);
  file.addEventListener("change", () => void choose(d));
  draft = d;
  ownPicture()?.again();
  render();
  name.focus();
  name.select();
}

function close() {
  if (draft?.busy === "saving") return;
  draft = null;
  render();
  document.querySelector<HTMLElement>(".account .account-row")?.focus();
}

/** For tests: no dialog, and no photo read. */
export function resetProfile() {
  draft = own = null;
}

/** The middle of `file` as a small JPEG, in a `data:` address. Drawing it again leaves the rest
 *  of the file behind, such as where the picture was taken. */
async function squarePhoto(file: File): Promise<string> {
  const src = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
  const image = new Image();
  image.src = src;
  await image.decode();
  const { x, y, side } = centredSquare(image.naturalWidth, image.naturalHeight);
  // Some SVGs have no size of their own, and would come out blank.
  if (!side) throw new Error("no size");
  const canvas = h("canvas", { width: String(SIDE), height: String(SIDE) });
  const g = canvas.getContext("2d")!;
  // A JPEG has no see-through parts, which would come out black.
  g.fillStyle = "#fff";
  g.fillRect(0, 0, SIDE, SIDE);
  g.imageSmoothingQuality = "high";
  g.drawImage(image, x, y, side, side, 0, 0, SIDE, SIDE);
  return canvas.toDataURL("image/jpeg", 0.9);
}

async function choose(d: Draft) {
  const file = d.file.files?.[0];
  if (!file || d.busy) return;
  d.busy = "opening";
  d.error = null;
  render();
  try {
    if (file.size > FILE_MAX) d.error = "That picture is too large. Choose one under 50 MB.";
    else d.photo = await squarePhoto(file);
  } catch {
    d.error = "That picture couldn't be opened. Try another.";
  }
  // Emptied, so choosing the same file again counts as a choice.
  d.file.value = "";
  d.busy = null;
  render();
}

async function save(d: Draft) {
  if (d.busy || signedInPerson()?.user_id !== d.owner) return;
  const typed = d.name.value.trim().replace(/\s+/g, " ");
  d.error = typed ? null : "Enter a name.";
  if (d.error) return render();
  d.busy = "saving";
  render();
  const edit = (cmd: string, args: Record<string, unknown> = {}) => call<Person>(cmd, { expectedUser: d.owner, ...args });
  try {
    if (d.photo !== undefined) {
      personEdited(d.photo ? await edit("auth_set_photo", { jpeg: d.photo.slice(d.photo.indexOf(",") + 1) }) : await edit("auth_remove_photo"));
      if (own?.user === d.owner) own.picture.set(d.photo);
      // Saved: if the name is refused, the next Save sends only that.
      d.photo = undefined;
    }
    if (typed !== d.before) {
      const after = await edit("auth_set_name", { name: typed });
      personEdited(after);
      if (recordedName(after) === d.before) d.error = "Your name couldn't be changed. Try another.";
      else if (after.name !== typed) toast(`Your name was saved as ${after.name}`);
    }
  } catch (e) {
    d.error = accountFailure(e);
    // What stopped working may be the sign-in itself.
    await rereadPerson();
  }
  d.busy = null;
  if (d.error) render();
  else close();
}

/** The Edit profile dialog, while it is open. */
export function profileOverlay(): HTMLElement | null {
  const d = draft;
  if (!d) return null;
  const frame = (...body: (Node | null)[]) => {
    const scrim = h(
      "div",
      { class: "whats-new-scrim" },
      h("div", { class: "whats-new dialog signin edit-profile", role: "dialog", "aria-modal": "true", "aria-label": "Edit profile" }, closeX(close), h("h2", {}, "Edit profile"), ...body),
    );
    return dismissible(scrim, {
      close,
      stillOpen: () => draft === d,
      unsaved: () => d.busy !== "saving" && (d.photo !== undefined || typedIn(scrim)),
      question: () => ({ title: "Discard your changes?", detail: "Your name and photo stay as they were.", yes: "Discard" }),
    });
  };
  const alert = (text: string) => h("p", { class: "error", role: "alert" }, text);
  const p = signedInPerson();
  // Nothing here may read or change someone else's account.
  if (p?.user_id !== d.owner) return frame(alert(p ? "A different account is signed in now. Close this and try again." : "You're signed out now. Close this, then log in again."));
  const saved = ownPicture()!;
  const shown = d.photo === undefined ? saved.now() : d.photo;
  // There may be one that can't be shown, and it can still be removed.
  const unread = d.photo === undefined && saved.failed();
  const choosePhoto = focusKeyed(button(shown ? "Change photo" : "Upload photo", () => d.file.click(), "btn"), "profile:photo", NAME);
  const remove = shown || unread ? focusKeyed(button("Remove photo", () => {
    // Over one nobody could see, this only drops the new choice; pressed again, it removes that one.
    d.photo = saved.now() || unread ? null : undefined;
    render();
  }, "link"), "profile:remove", "profile:photo") : null;
  const cancel = focusKeyed(button("Cancel", close, "btn"), "profile:cancel", NAME);
  const go = focusKeyed(h("button", { type: "submit", class: "btn primary" }, d.busy === "saving" ? "Saving…" : "Save"), "profile:save", NAME);
  for (const b of [choosePhoto, remove, go]) if (b) b.disabled = !!d.busy;
  cancel.disabled = d.busy === "saving";
  d.name.readOnly = d.busy === "saving";
  const form = h(
    "form",
    {},
    h("div", { class: "profile-photo" }, avatar(d.name.value.trim() || d.before, shown), choosePhoto, remove, d.file),
    unread ? alert(stop.state?.stopped ? "Your photo isn't loaded while everything is stopped." : "Your photo couldn't be loaded.") : null,
    h("label", { class: "profile-name" }, h("span", {}, "Name"), d.name),
    h("p", { class: "help" }, "People in projects you share or join see your name and photo."),
    d.error ? alert(d.error) : null,
    h("div", { class: "actions" }, cancel, go),
  );
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void save(d);
  });
  return frame(form);
}
