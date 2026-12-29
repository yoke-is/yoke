// What attachments add to a message, apart from the DOM.
import { fencePasted } from "./pasteLogic";
import { trimSpace } from "./whiteSpace";

export interface Attachment {
  /** Where the project's agents can read it. */
  path: string;
  name: string;
  /** A small picture of an image, as a data URL; absent for other files. */
  thumb?: string;
  /** A readable image persisted with the message, independent of the source file. */
  image?: string;
  /** A text file's words, for a project joined from another Mac: its message carries them. */
  text?: undefined;
  /** The id of the sketch this is the picture of, which the Library keeps once. */
  sketch?: string;
}

/** What an invited member attaches is inside the message, with no file path on the host's Mac. */
export type DraftAttachment = Attachment | RoomPicture | RoomText;
/** An invited member's picture: `image` is what the message carries, fitted from `source`, the
 *  picture as pasted, which is kept so it can be fitted again when another one is added. */
export interface RoomPicture { path?: undefined; name: string; thumb: string; image: string; source?: string; text?: undefined }
/** An invited member's text file: the message carries its words. */
export interface RoomText { path?: undefined; name: string; thumb?: undefined; image?: undefined; text: string }

/** The person's words, text files, paths the agents can read, and images the conversation keeps. */
export function withAttachments(text: string, files: DraftAttachment[]): string {
  if (!files.length) return text;
  const texts = files.flatMap((f) => f.text === undefined ? [] : [fencePasted(f.text, f.name)]);
  const paths = files.flatMap((f) => f.path ? [`- ${f.path}`] : []);
  const list = paths.length ? `Attached:\n${paths.join("\n")}` : "";
  const images = files.filter((f) => f.image).map((f) => `![${f.name.replace(/[\[\]\r\n]/g, " ")}](${f.image})`).join("\n\n");
  return [text.trimEnd(), ...texts, list, images].filter(Boolean).join("\n\n");
}

/** Add `f` unless the same path is already attached. */
export function adding(files: DraftAttachment[], f: DraftAttachment): DraftAttachment[] {
  return f.path && files.some((x) => x.path === f.path) ? files : [...files, f];
}

/** A file a sent message carries, as the message's own text records it. */
export interface SentFile {
  /** Where the project's agents read it; absent for a picture with no path of its own. */
  path?: string;
  name: string;
  /** The picture the message kept of it (a data URL or a thread's image reference). */
  picture?: string;
  pdf: boolean;
}

const PICTURE = /^!\[([^\]\n]*)\]\((data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}|yoke-image:[A-Za-z0-9]+\.\d+\.\d+\.\d+(?:\.\d+\.\d+)?)\)$/;
/** The picture a line of a message holds in full, as a data URL; null for any other line. */
export function embeddedPicture(line: string): { alt: string; src: string } | null {
  const m = PICTURE.exec(trimSpace(line));
  return m?.[2].startsWith("data:") ? { alt: m[1], src: m[2] } : null;
}
const PICTURED = /\.(png|jpe?g|gif|heic|webp|tiff?|bmp|pdf)$/i;
/** The name another Mac's copy of an attachment is saved under (capture.rs `attach`). */
const REMOTE_COPY = /^yoke-attach-[0-9A-HJKMNP-TV-Z]{26}-/;
const isPdf = (name: string) => /\.pdf$/i.test(name);

/** What a file at `path` is called: its file name, without the prefix a copy on another Mac gets. */
export function fileName(path: string): string {
  return (path.split("/").pop() ?? path).replace(REMOTE_COPY, "");
}

/** The paths kept by the Screenshot button and by capture.rs when it copies one to another Mac. */
export function isCapturedScreenshot(file: SentFile): boolean {
  const path = file.path;
  if (!path || !file.picture || file.pdf) return false;
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (/\/yoke-shots\/Screenshot-[0-9A-HJKMNP-TV-Z]+\.png$/.test(path)) return true;
  return REMOTE_COPY.test(name) && /^Screenshot-[0-9A-HJKMNP-TV-Z]{26}\.png$/.test(fileName(path));
}

/** The id of the sketch whose picture is at `path`, also when copied to another Mac. */
export function sketchId(path = ""): string | undefined {
  return /(?:\/|-)Sketch-([0-9A-HJKMNP-TV-Z]{26})\.png$/.exec(path)?.[1];
}

/** Whether `alt`, a picture's caption, names the file at `path` (whose copy on another Mac
 *  has a name with only letters, digits, `.`, `-` and `_`). */
function names(alt: string, path: string): boolean {
  const name = fileName(path);
  return name === alt.trim() || name === alt.trim().replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
}

/** The words of a message `withAttachments` built, and the files it carries with the picture
 *  kept of each; null when the text doesn't end with its Attached list. */
export function sentAttachments(text: string): { body: string; files: SentFile[] } | null {
  const lines = text.split("\n");
  // The pictures come last, after a blank line each.
  let end = lines.length;
  const pictures: { alt: string; src: string }[] = [];
  while (end > 0) {
    const line = trimSpace(lines[end - 1]);
    const m = PICTURE.exec(line);
    if (!line) end--;
    else if (m) {
      pictures.unshift({ alt: m[1], src: m[2] });
      end--;
    } else break;
  }
  let start = end;
  while (start > 0 && /^- \/\S/.test(lines[start - 1])) start--;
  if (start === end || start === 0 || lines[start - 1] !== "Attached:") return null;
  if (start > 1 && lines[start - 2] !== "") return null;
  const files: SentFile[] = lines.slice(start, end).map((l) => {
    const path = l.slice(2);
    const name = fileName(path);
    return { path, name, pdf: isPdf(name) };
  });
  // Each picture belongs to the first file after the last one matched that it names; a
  // sketch is captioned with its note, so it falls to the next file that can have a picture.
  let from = 0;
  const loose: SentFile[] = [];
  for (const { alt, src } of pictures) {
    let at = files.findIndex((f, i) => i >= from && !f.picture && names(alt, f.path!));
    if (at < 0) at = files.findIndex((f, i) => i >= from && !f.picture && PICTURED.test(f.name));
    if (at < 0) {
      loose.push({ name: alt, picture: src, pdf: isPdf(alt) });
      continue;
    }
    files[at].picture = src;
    if (alt.trim() && !names(alt, files[at].path!)) files[at].name = alt.trim();
    from = at + 1;
  }
  return { body: lines.slice(0, Math.max(0, start - 2)).join("\n"), files: [...files, ...loose] };
}
