// The Library commands for the mock page, kept in memory for the page's life.
// `?library=demo` starts each project with a few items of every kind. `?artifacts`: `handOver` puts
// a framework and a sketch on an epic's card, as an agent's do.
import { localThumbnailKind, MAX_BYTES, type EditVersion, type LibraryItem, type UndoEdit } from "../src/libraryLogic";

interface Stored {
  item: LibraryItem;
  data?: string;
}
const shelves = new Map<string, Stored[]>();
const removed = new Map<string, Stored>();
const replaced = new Map<string, Stored>();
/** Who added an item over the room: an Owner then, or someone else. Items added on the host's
 *  Mac have none, as the core's `room_adder`. A Team lead may change only a "member" one, a
 *  short form of `lead_may_change` in src-tauri/src/room.rs, which also counts an adder who is
 *  an Owner now. */
const adders = new Map<string, "owner" | "member">();
let seq = 0;

/** An id shaped like the core's ULIDs, so references to mock items work as they would. */
const demoId = (n: number) => `01JFDEMQ${String(n).padStart(18, "0")}`;

const b64 = (text: string) => btoa(unescape(encodeURIComponent(text)));

function checkVersion(item: LibraryItem, version: EditVersion) {
  if ((version.title !== undefined && item.title !== version.title) || (version.file !== undefined && item.file !== version.file)
    || (version.labels !== undefined && version.labels.join() !== (item.labels ?? []).join())) {
    throw { kind: "invalid", message: "This item has changed. Open it again to see the latest version." };
  }
}


function demo(picture: string): Stored[] {
  const at = Date.UTC(2026, 11, 15, 17);
  const notes = "Launch checklist\n\n1. Freeze the release branch on Tuesday.\n2. Record the walkthrough video.\n3. Post the changelog and the Features page together.\n\nOwner: AD. Risks: the merge queue is slow before noon, so land the last PRs early.";
  return [
    { item: { id: demoId(1), kind: "file", title: "Onboarding screen.png", mime: "image/png", size: 18_400, excerpt: "", file: `${demoId(1)}.png`, added_by: "AD", added_at: at, host_added: true }, data: picture.split(",")[1] },
    { item: { id: demoId(2), kind: "text", title: "Launch checklist", mime: "text/plain", size: notes.length, excerpt: notes.slice(0, 280), file: `${demoId(2)}.txt`, added_by: "AD", added_at: at - 3_600_000 }, data: b64(notes) },
    { item: { id: demoId(3), kind: "url", title: "yoke.is", mime: "", size: 0, excerpt: "https://yoke.is/docs", url: "https://yoke.is/docs", added_by: "AD", added_at: at - 7_200_000 } },
    { item: { id: demoId(4), kind: "audio", title: "Standup voice note", mime: "audio/wav", size: 44, excerpt: "", file: `${demoId(4)}.wav`, added_by: "AD", added_at: at - 86_400_000 }, data: silentWav() },
    { item: { id: demoId(5), kind: "file", title: "Pricing model Q1.xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 48_210, excerpt: "", file: `${demoId(5)}.xlsx`, added_by: "AD", added_at: at - 2 * 86_400_000 } },
  ];
}

/** What an agent made out of a conversation, as the core keeps it for the epic `card`: a framework and
 *  a sketch of it, `picture`, a PNG in base64. */
export function handOver(project: string, card: string, picture: string) {
  const framework = `# Repair cafe: a framework

An evening where neighbours fix things together, so the skill goes home with the thing.

## The evening in three moments

1. **Arrive** and say what's broken.
2. **Sit with a fixer.** The owner's hands do the work.
3. **Leave** with the thing *and* the skill.

## What has to stay true

| Rule | Why |
| --- | --- |
| It stays free | Anyone can come |
| Owners do the repair | The skill goes home |
| Every repair is written down | The next person finds it |
`;
  const now = Date.now();
  const made = (n: number, title: string, mime: string, ext: string, data: string, more: Partial<LibraryItem>): Stored => ({
    item: { id: demoId(n), kind: "file", title, mime, size: atob(data).length, excerpt: "", file: `${demoId(n)}.${ext}`, added_by: "finch", added_at: now + n, host_added: true, card, ...more }, data,
  });
  shelves.set(project, [...(shelves.get(project) ?? []),
    made(40, "Repair cafe framework", "text/markdown", "md", b64(framework), { excerpt: framework.slice(0, 280) }),
    made(41, "How the evening runs", "image/png", "png", picture, { sketch: true })]);
}

/** A valid, empty WAV, so the audio player has something to load. */
function silentWav(): string {
  const b = new Uint8Array(44);
  const v = new DataView(b.buffer);
  const s = (o: number, t: string) => [...t].forEach((c, i) => (b[o + i] = c.charCodeAt(0)));
  s(0, "RIFF"); v.setUint32(4, 36, true); s(8, "WAVE"); s(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  s(36, "data"); v.setUint32(40, 0, true);
  return btoa(String.fromCharCode(...b));
}

/** Decode the supplied fixture and return a small PNG like the host renderer does. */
async function imagePreview(mime: string, data: string): Promise<string | null> {
  const picture = new Image();
  picture.src = `data:${mime};base64,${data}`;
  try {
    await picture.decode();
  } catch {
    return null;
  }
  const scale = Math.min(1, 640 / Math.max(picture.naturalWidth, picture.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(picture.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(picture.naturalHeight * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(picture, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png");
}

type Opts = { /** Whether a message the host sent, and didn't delete, lists a file whose path ends so. */ carried: (file: string) => boolean; demo: boolean; draft: boolean; picture: () => string; pdfPage: () => string; guest: { name: string; access: string } | null; priya?: boolean };

/** `?library=draft`: the demo items and a sketch kept as a draft, which nothing in the app makes yet. */
const draftItem = (picture: string): Stored => ({ item: { id: demoId(6), kind: "file", title: "Empty state idea", mime: "image/png", size: 18_400, excerpt: "", file: `${demoId(6)}.png`, sketch: true, draft: true, added_by: "AD", added_at: Date.UTC(2026, 11, 14, 17), host_added: true }, data: picture.split(",")[1] });

/** `?personpanel`: two things Priya added from her Mac over the room, so this Mac doesn't decode them
 *  unasked, and a picture the host added on this Mac, under the name host_name gives. */
function personPanelItems(picture: string): Stored[] {
  const at = Date.UTC(2026, 11, 16, 17);
  const brief = "Onboarding copy, second pass: shorter welcome line, one sentence per step.";
  return [
    { item: { id: demoId(20), kind: "file", title: "Welcome screen draft.png", mime: "image/png", size: 18_400, excerpt: "", file: `${demoId(20)}.png`, added_by: "Priya Nair", added_at: at }, data: picture.split(",")[1] },
    { item: { id: demoId(21), kind: "text", title: "Copy notes", mime: "text/plain", size: brief.length, excerpt: brief, file: `${demoId(21)}.txt`, added_by: "Priya Nair", added_at: at - 3_600_000 }, data: b64(brief) },
    { item: { id: demoId(22), kind: "file", title: "Pricing page.png", mime: "image/png", size: 18_400, excerpt: "", file: `${demoId(22)}.png`, added_by: "Me", added_at: at, host_added: true }, data: picture.split(",")[1] },
  ];
}

/** The saved-file extensions the core opens (`OPENS` in src-tauri/src/library.rs). */
const OPENS = new Set(["pdf", "png", "jpg", "jpeg", "gif", "webp", "heic", "tif", "tiff", "bmp", "txt", "md", "csv", "tsv", "json", "rtf", "log", "mp3", "m4a", "wav", "ogg", "webm", "aac", "flac", "mp4", "mov", "m4v", "docx", "xlsx", "pptx", "key", "numbers", "pages"]);
const opens = (file?: string) => !!file && OPENS.has(/\.([^./]+)$/.exec(file)?.[1].toLowerCase() ?? "");

/** An item as the core gives it to the window, with whether Open works on it. */
const shown = (i: LibraryItem, { guest, carried }: Opts): LibraryItem => ({
  ...i,
  opens: !guest && opens(i.file),
  // As `mark_attached`; an invited person is told neither.
  ...(guest ? { draft: undefined, copied_from: undefined } : i.copied_from && carried(i.copied_from.split("/").pop()!) ? { attached: true } : {}),
  ...(guest?.access === "lead" && adders.get(i.id) === "member" && { lead_edit: true }),
});

/** `guest`: the page is a guest's, whose asks the host's app answers as their role allows. */
export function libraryMock(cmd: string, a: Record<string, unknown>, opts: Opts): unknown {
  const out = answer(cmd, a, opts);
  if (!["library_list", "library_add", "library_add_attachment", "library_add_sketch", "library_edit", "library_remove", "library_restore"].includes(cmd)) return out;
  return Array.isArray(out) ? out.map((i: LibraryItem) => shown(i, opts)) : shown(out as LibraryItem, opts);
}

function answer(cmd: string, a: Record<string, unknown>, opts: Opts): unknown {
  const id = String(a.id);
  if (!shelves.has(id)) {
    shelves.set(id, [...(opts.demo ? demo(opts.picture()) : []), ...(opts.draft ? [draftItem(opts.picture())] : []), ...(opts.priya ? personPanelItems(opts.picture()) : [])]);
    // Priya, a Collaborator, added her two over the room.
    if (opts.priya) [demoId(20), demoId(21)].forEach((i) => adders.set(i, "member"));
  }
  const shelf = shelves.get(id)!;
  const g = opts.guest;
  // The host's own refusals (OWNERS_EDIT and LEAD_EDIT in src-tauri/src/library_room.rs).
  if (g && g.access !== "owner" && (cmd === "library_remove" || cmd === "library_restore" || cmd === "library_edit")) {
    if (g.access !== "lead") throw { kind: "invalid", message: "Only Admins and Team leads can change or remove Library items" };
    if (adders.get(String(a.item)) !== "member") throw { kind: "invalid", message: "A Team lead can't change or remove what an Admin or the owner added" };
  }
  if (g?.access === "viewer" && cmd === "library_add") throw { kind: "invalid", message: "Viewers can only look." };
  // The room's add carries no card: an invited person's that names one is refused, as add_ask does.
  if (g && cmd === "library_add" && (a.item as { card?: string }).card) throw { kind: "invalid", message: "Files go on a card from the project owner's Mac only." };
  switch (cmd) {
    case "library_list":
      return shelf.map((s) => s.item).sort((x, y) => y.added_at - x.added_at);
    case "library_add": {
      const n = a.item as { kind: LibraryItem["kind"]; title?: string; mime?: string; data?: string; text?: string; url?: string; card?: string; follows?: string };
      if (n.follows !== undefined && !shelf.some((s) => s.item.id === n.follows)) throw { kind: "invalid", message: "The item this follows up isn't in the Library any more. Add it without the link." };
      const itemId = demoId(100 + ++seq);
      const base = { id: itemId, kind: n.kind, added_by: g?.name ?? "AD", added_at: Date.now(), host_added: !g, ...(n.card ? { card: n.card } : {}), ...(n.follows ? { follows: n.follows } : {}) };
      let s: Stored;
      if (n.kind === "url") {
        if (!/^https?:\/\/[^/\s]/.test(n.url ?? "")) throw { kind: "invalid", message: "Add a web address that starts with http:// or https://." };
        s = { item: { ...base, title: n.title || new URL(n.url!).host, mime: "", size: 0, excerpt: n.url!, url: n.url } };
      } else if (n.kind === "text") {
        const text = n.text ?? "";
        if (!text.trim()) throw { kind: "invalid", message: "Paste some text to add." };
        s = { item: { ...base, title: n.title?.trim() || text.trim().split("\n")[0].slice(0, 80), mime: "text/plain", size: text.length, excerpt: text.trim().slice(0, 280), file: `${itemId}.txt` }, data: b64(text) };
      } else {
        const size = Math.floor(((n.data ?? "").length * 3) / 4);
        const extension = /\.[a-z0-9]{1,8}$/i.exec(n.title ?? "")?.[0].toLowerCase() ?? "";
        s = { item: { ...base, title: n.title || (n.kind === "audio" ? "Voice recording" : "Untitled file"), mime: (n.mime ?? "").split(";")[0] || "application/octet-stream", size, excerpt: "", file: `${itemId}${extension}`, ...(/;\s*yoke=sketch$/.test(n.mime ?? "") ? { sketch: true } : {}) }, data: n.data };
      }
      shelf.push(s);
      if (g) adders.set(itemId, g.access === "owner" ? "owner" : "member");
      return s.item;
    }
    // The real one reads the file the message attached on the host's Mac; here, a 1x1 picture.
    case "library_add_attachment":
    case "library_add_sketch": {
      const name = cmd === "library_add_sketch" ? String(a.title) : String(a.path).split("/").pop() || "file";
      const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
      const s: Stored = { item: { id: demoId(100 + ++seq), kind: "file", title: name, mime: cmd === "library_add_sketch" || /\.png$/i.test(name) ? "image/png" : "application/octet-stream", size: 68, excerpt: "", file: name, ...(cmd === "library_add_sketch" ? { sketch: true, copied_from: `/tmp/yoke-shots/Sketch-${a.sketch}.png` } : { copied_from: String(a.path) }), added_by: "AD", added_at: Date.now(), host_added: true }, data };
      shelf.push(s);
      return s.item;
    }
    case "library_content": {
      const s = shelf.find((x) => x.item.id === a.item);
      if (!s?.data) throw { kind: "invalid", message: "Nothing saved for that item." };
      return { mime: s.item.mime, data: s.data };
    }
    case "library_preview": {
      const s = shelf.find((x) => x.item.id === a.item);
      if (g || !s?.data || s.item.size > MAX_BYTES) return null;
      const kind = localThumbnailKind(s.item);
      if (kind === "pdf" && !s.item.host_added && a.requested !== true) return null;
      if (kind === "pdf") return atob(s.data.slice(0, 8)).startsWith("%PDF-") ? opts.pdfPage() : null;
      return kind === "image" ? imagePreview(s.item.mime, s.data) : null;
    }
    // The real ones open the file on the host Mac, or copy it into ~/Downloads and return its name.
    case "library_open":
    case "library_download": {
      const s = shelf.find((x) => x.item.id === a.item);
      if (!s?.item.file) throw { kind: "invalid", message: "A link has no saved content." };
      if (cmd === "library_open" && !opens(s.item.file)) throw { kind: "invalid", message: "This file can only be downloaded." };
      if (cmd === "library_open") return null;
      // The core names the copy by its title, with the saved file's extension when the title lacks it.
      const ext = /\.[^./]+$/.exec(s.item.file)?.[0] ?? ".bin";
      return s.item.title.toLowerCase().endsWith(ext.toLowerCase()) ? s.item.title : `${s.item.title}${ext}`;
    }
    case "library_edit": {
      const s = shelf.find((x) => x.item.id === a.item);
      if (!s) throw { kind: "invalid", message: "no Library item" };
      const change = a.change as { title?: string; text?: string; labels?: string[]; expected: EditVersion };
      checkVersion(s.item, change.expected);
      if (change.labels) s.item = { ...s.item, labels: change.labels };
      if (change.title !== undefined) {
        if (!change.title.trim()) throw { kind: "invalid", message: "Give it a title." };
        s.item = { ...s.item, title: change.title.trim().slice(0, 200) };
      }
      if (change.text !== undefined) {
        if (s.item.kind !== "text") throw { kind: "invalid", message: "Only a text item's words can be changed." };
        if (!change.text.trim()) throw { kind: "invalid", message: "A text item needs some words; remove it instead." };
        if (s.item.file) replaced.set(s.item.file, { ...s });
        s.item = { ...s.item, file: `${s.item.id}.${++seq}.txt`, size: change.text.length, excerpt: change.text.trim().slice(0, 280) };
        s.data = b64(change.text);
      }
      return s.item;
    }
    case "library_remove": {
      const at = shelf.findIndex((x) => x.item.id === a.item);
      if (at < 0) throw { kind: "invalid", message: "no Library item" };
      const [s] = shelf.splice(at, 1);
      removed.set(s.item.id, s);
      return s.item;
    }
    case "library_restore": {
      if (a.edit) {
        const s = shelf.find((x) => x.item.id === a.item);
        if (!s) throw { kind: "invalid", message: "no Library item" };
        const { before, expected } = a.edit as UndoEdit;
        checkVersion(s.item, expected);
        if (before.file) {
          const old = replaced.get(before.file);
          if (!old || old.item.id !== s.item.id) throw { kind: "invalid", message: "The earlier words aren't available any more." };
          if (s.item.file) replaced.set(s.item.file, { ...s });
          replaced.delete(before.file);
          s.item = { ...s.item, file: before.file, excerpt: old.item.excerpt, size: old.item.size };
          s.data = old.data;
        }
        if (before.labels) s.item = { ...s.item, labels: before.labels };
        if (before.title !== undefined) s.item = { ...s.item, title: before.title };
        return s.item;
      }
      const s = removed.get(String(a.item));
      if (!s) throw { kind: "invalid", message: "That item can't be brought back any more." };
      removed.delete(s.item.id);
      shelf.push(s);
      return s.item;
    }
  }
  throw { kind: "invalid", message: `unknown ${cmd}` };
}
