// Feedback on one image in a chat message: a reaction or an annotation is a reply quoting that
// image, so it is kept in the thread and reaches the agent the way any reply does.
import type { ReplyReference } from "./replyLogic";
import { decodeReply } from "./replyLogic";
import type { Author, Turn } from "./thread";

export type Reaction = "up" | "down";
export const REACTION_TEXT: Record<Reaction, string> = { up: "👍", down: "👎" };

/** `message` narrowed to its `image`th image (from 1). */
export function imageReference(message: ReplyReference, image: number, alt: string): ReplyReference {
  return { ...message, image, text: `[Image ${image}${alt.trim() ? `: ${alt.trim()}` : ""}]` };
}

const who = (a: Author) => (a.role === "host" ? "host" : `guest:${a.id ?? ""}`);
const reactionIn = (text: string): Reaction | null =>
  (Object.keys(REACTION_TEXT) as Reaction[]).find((r) => REACTION_TEXT[r] === text.trim()) ?? null;

/** Each person's latest reaction to image `image` of the message `source` names, counted. */
export function imageReactions(all: Turn[], source: string, image: number, viewer: Author): { up: number; down: number; mine: Reaction | null } {
  const latest = new Map<string, Reaction>();
  for (const t of all) {
    if (t.cancelled || t.posted) continue;
    const reaction = reactionIn(t.text);
    if (!reaction) continue;
    const ref = decodeReply(t.context);
    if (ref?.source !== source || ref.image !== image) continue;
    latest.set(who(t.author), reaction);
  }
  const values = [...latest.values()];
  return { up: values.filter((r) => r === "up").length, down: values.filter((r) => r === "down").length, mine: latest.get(who(viewer)) ?? null };
}

/** Widest an image opens on the canvas, so a large screenshot leaves room to draw around it. */
const FIT = 560;

/** A canvas scene holding the picture `dataUrl` as one locked image to draw over. */
export function annotationScene(dataUrl: string, width: number, height: number): string {
  const scale = Math.min(1, FIT / Math.max(width, height, 1));
  const fileId = `annotate-${dataUrl.length}-${Math.round(width)}x${Math.round(height)}`;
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
