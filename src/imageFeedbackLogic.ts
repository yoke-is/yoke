// Feedback on one image in a chat message: a reaction or an annotation is a reply quoting that
// image, so it is kept in the thread and reaches the agent the way any reply does.
import type { ReplyReference } from "./replyLogic";
import { decodeReply } from "./replyLogic";
import type { Author, Turn } from "./thread";
import { parseMarkdown } from "./markdown";

export type Reaction = "up" | "down";
export const REACTION_TEXT: Record<Reaction, string> = { up: "👍", down: "👎" };
/** What taking a reaction back sends: a reply quoting the same image, so it reaches an agent that has
 *  already read the reaction. `image_reaction` in src-tauri/src/chat.rs knows these words too. */
export const TAKE_BACK_TEXT: Record<Reaction, string> = { up: "Took back my 👍", down: "Took back my 👎" };

/** An option's letter at the start of a caption, A to H: "Option B", "B", "B: Dark header", "(C) …",
 *  "D. …", "E — …". A capital alone before other words ("A photo of …") is no option. */
const OPTION = /^\s*(?:option\s+([A-H])(?![\p{L}\p{N}])|\(([A-H])\)|([A-H])(?=\s*$|\s*[:.)](?:\s|$)|\s+[-–—]))\s*[:.)\-–—,]?\s*/iu;
/** A caption that compares options: a joiner right after the first letter, then another option
 *  ("Option A vs Option B", "A and B", "A/B split"). Only after "option" may a letter be lower case,
 *  so "Option B, a darker header" and "Option B: like Option A" each still name one. */
const COMPARES = /^\s*(?:[Oo]ption\s+[A-Ha-h]|\(?[A-H]\)?)\s*(?:and|or|vs\.?|versus|&|\/|,)\s*(?:[Oo]ption\s+[A-Ha-h]|\(?[A-H]\)?)(?![\p{L}\p{N}])/u;

/** The option a caption names, and the rest of the caption, or null when it names none. */
export function captionOption(alt: string): { option: string; rest: string } | null {
  const m = OPTION.exec(alt);
  const letter = m?.[1] ?? m?.[2] ?? m?.[3];
  // Only "Option x" may be lower case: a bare "a." or "(b)" is as likely a list mark as a choice.
  if (!m || !letter || (!m[1] && letter !== letter.toUpperCase())) return null;
  return COMPARES.test(alt) ? null : { option: letter.toUpperCase(), rest: alt.slice(m[0].length).trim() };
}

/** Whether a message shows a picture captioned as an option, so one a person can choose. */
export function offersOption(text: string): boolean {
  // Most messages hold no picture, so they aren't parsed.
  return text.includes("![") && parseMarkdown(text).some((b) => b.kind === "image" && captionOption(b.alt) !== null);
}

/** What a person sends to choose an option: the reply quoting its image carries the letter too. */
export const choiceText = (option: string) => `Option ${option}`;

/** `message` narrowed to its `image`th image (from 1), naming the option its caption gives. */
export function imageReference(message: ReplyReference, image: number, alt: string): ReplyReference {
  const named = captionOption(alt);
  if (named) return { ...message, image, option: named.option, text: `[Option ${named.option}, image ${image}${named.rest ? `: ${named.rest}` : ""}]` };
  return { ...message, image, text: `[Image ${image}${alt.trim() ? `: ${alt.trim()}` : ""}]` };
}

const who = (a: Author) => (a.role === "host" ? "host" : a.id ? `guest:${a.id}` : `guest-named:${a.name}`);
const saysReaction = (text: string, words: Record<Reaction, string>): Reaction | null =>
  (["up", "down"] as Reaction[]).find((r) => words[r] === text.trim()) ?? null;

/** What a turn does to the reactions on the image it quotes: `reaction` is null when it takes one
 *  back. Null for a turn that is neither, or quotes no image. */
function reactionTo(t: Turn): { reaction: Reaction | null; source: string; image: number } | null {
  const reaction = saysReaction(t.text, REACTION_TEXT);
  if (!reaction && !saysReaction(t.text, TAKE_BACK_TEXT)) return null;
  const ref = decodeReply(t.context);
  return ref?.image !== undefined ? { reaction, source: ref.source, image: ref.image } : null;
}

/** A thumbs up or down quoting an image, or one taken back: feedback that needs no answer. */
export function isReaction(t: Turn): boolean {
  return reactionTo(t) !== null;
}

/** A turn that doesn't count: cancelled, refused before it went, or an agent's post. */
const dropped = (t: Turn) => !!(t.cancelled || t.posted || t.notSent);

/** Whether the reaction `t` is was taken back by whoever sent it, before they reacted to that image again. */
export function takenBack(all: Turn[], t: Turn): boolean {
  const mine = reactionTo(t);
  if (!mine?.reaction) return false;
  const next = all.slice(all.findIndex((x) => x.id === t.id) + 1).find((x) => {
    const r = dropped(x) || who(x.author) !== who(t.author) ? null : reactionTo(x);
    return r?.source === mine.source && r.image === mine.image;
  });
  return !!next && !reactionTo(next)!.reaction;
}

/** Each person's latest reaction to image `image` of the message `source` names, counted. */
export function imageReactions(all: Turn[], source: string, image: number, viewer: Author): { up: number; down: number; mine: Reaction | null } {
  const latest = new Map<string, Reaction>();
  for (const t of all) {
    if (dropped(t)) continue;
    const r = reactionTo(t);
    if (r?.source !== source || r.image !== image) continue;
    if (r.reaction) latest.set(who(t.author), r.reaction);
    else latest.delete(who(t.author));
  }
  const values = [...latest.values()];
  return { up: values.filter((r) => r === "up").length, down: values.filter((r) => r === "down").length, mine: latest.get(who(viewer)) ?? null };
}

/** The image the viewer last chose as an option in the message `id` names, across all of its replies, or null. */
export function chosenImage(all: Turn[], id: string, viewer: Author): { source: string; image: number; option: string } | null {
  let chosen: { source: string; image: number; option: string } | null = null;
  for (const t of all) {
    if (t.cancelled || t.posted || who(t.author) !== who(viewer)) continue;
    const ref = decodeReply(t.context);
    if (ref?.id === id && ref.option && ref.image !== undefined && t.text.trim() === choiceText(ref.option)) chosen = { source: ref.source, image: ref.image, option: ref.option };
  }
  return chosen;
}

/** A short FNV-1a digest of `text`, so two different pictures don't share a canvas file id. */
function fingerprint(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return `${text.length.toString(36)}-${(hash >>> 0).toString(36)}`;
}

/** Widest an image opens on the canvas, so a large screenshot leaves room to draw around it. */
const FIT = 560;

/** A canvas scene holding the picture `dataUrl` as one locked image to draw over. */
export function annotationScene(dataUrl: string, width: number, height: number): string {
  const scale = Math.min(1, FIT / Math.max(width, height, 1));
  const fileId = `annotate-${fingerprint(dataUrl)}`;
  const mimeType = /^data:([^;,]+)/.exec(dataUrl)?.[1] ?? "image/png";
  const element = {
    type: "image", id: "annotated-image", fileId, status: "saved", scale: [1, 1], crop: null,
    x: 0, y: 0, width: Math.round(width * scale), height: Math.round(height * scale), angle: 0,
    strokeColor: "transparent", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 1, strokeStyle: "solid",
    roughness: 0, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 1, version: 1, versionNonce: 1,
    isDeleted: false, boundElements: null, updated: 1, link: null, locked: true,
  };
  return JSON.stringify({
    type: "excalidraw", version: 2, source: "yoke", elements: [element],
    appState: { viewBackgroundColor: "#ffffff" },
    files: { [fileId]: { id: fileId, mimeType, dataURL: dataUrl, created: 1 } },
  });
}

/** `scene` with all it holds marked as from a row only the host sees. The mark is in the drawing, so it stays
 *  through a draft, a kept sketch and an attached one. */
export function hostOnlyScene(scene: string): string {
  const drawn = JSON.parse(scene);
  for (const element of drawn.elements) element.customData = { ...element.customData, hostOnly: true };
  return JSON.stringify(drawn);
}
export const isHostOnlyScene = (scene: string | null): boolean =>
  !!scene && !!JSON.parse(scene).elements?.some((element: { customData?: { hostOnly?: boolean } }) => element.customData?.hostOnly);
