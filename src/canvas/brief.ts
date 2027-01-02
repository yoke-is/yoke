// A canvas put into words for agents (brief.md beside its picture): its frames,
// the text in each, arrows as edges between what they join, links and images.

interface El {
  id: string;
  type: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  isDeleted?: boolean;
  text?: string;
  name?: string | null;
  containerId?: string | null;
  frameId?: string | null;
  link?: string | null;
  fileId?: string | null;
  boundElements?: readonly { id: string; type: string }[] | null;
  startBinding?: { elementId: string } | null;
  endBinding?: { elementId: string } | null;
  backgroundColor?: string;
}

interface Scene {
  elements?: El[];
  files?: Record<string, { mimeType?: string }>;
}

const one = (s: string) => s.replace(/\s+/g, " ").trim();
const a = (type: string) => `${/^[aeiou]/.test(type) ? "an" : "a"} ${type}`;
/** Top to bottom, then left to right: the order a person reads a board in. Strictly by y
 *  first, so of two notes on one row the one placed a little higher comes first. */
const byPlace = (p: El, q: El) => (p.y ?? 0) - (q.y ?? 0) || (p.x ?? 0) - (q.x ?? 0);

/** An image picked but never placed, which no editor shows, so nobody could delete it. */
const unplaced = (e: El) => e?.type === "image" && e.width === 0 && e.height === 0;

/** Whether the scene's file text has anything drawn on it. */
export function hasDrawing(sceneText: string): boolean {
  try {
    const els = (JSON.parse(sceneText) as Scene).elements;
    return Array.isArray(els) && els.some((e) => e && !e.isDeleted && !unplaced(e));
  } catch {
    return false;
  }
}

/** The scene's file text as agents get it, without images never placed, and with the data of only the
 *  images on it. Refuses one with an image whose data isn't in it: agents would get a drawing with a
 *  hole in it. */
export function forAgents(sceneText: string): string {
  const scene = JSON.parse(sceneText) as Scene;
  const files = scene.files ?? {};
  const elements = (scene.elements ?? []).filter((e) => !unplaced(e));
  const shown = elements.filter((e) => e?.type === "image" && !e.isDeleted).map((e) => e.fileId ?? "");
  if (shown.some((id) => !files[id]))
    throw { kind: "image", message: "an image on the canvas hasn't come through. Images over 1 MB aren't shared live. Delete it or use a smaller one, then send it again" };
  return JSON.stringify({ ...scene, elements, files: scene.files && Object.fromEntries(shown.map((id) => [id, files[id]])) });
}

/** The scene's file text as markdown, or null when it isn't a scene. */
export function canvasBrief(sceneText: string, bead: string, canvas: string): string | null {
  let scene: Scene;
  try {
    scene = JSON.parse(sceneText) as Scene;
  } catch {
    return null;
  }
  if (!scene || !Array.isArray(scene.elements)) return null;
  const live = scene.elements.filter((e) => e && typeof e.id === "string" && !e.isDeleted);
  const byId = new Map(live.map((e) => [e.id, e]));
  /** The words on a shape, arrow or text: its own text, or the text bound inside it. */
  const words = (e: El): string => {
    if (e.type === "text") return one(e.text ?? "");
    const bound = (e.boundElements ?? []).find((b) => b.type === "text");
    const t = bound ? byId.get(bound.id) : undefined;
    return t ? one(t.text ?? "") : "";
  };
  const frameName = (e: El) => one(e.name ?? "") || "Untitled frame";
  /** How an arrow's end is named: its words, else the frame's name, else what it is. */
  const label = (id: string | undefined): string => {
    const e = id ? byId.get(id) : undefined;
    if (!e) return "(nothing)";
    if (e.type === "frame" || e.type === "magicframe") return frameName(e);
    return words(e) || a(e.type);
  };

  const frames = live.filter((e) => e.type === "frame" || e.type === "magicframe");
  const arrows = live.filter((e) => e.type === "arrow");
  // Text on a shape or an arrow is part of it; text alone is its own item.
  const notes = live.filter((e) => e.type !== "arrow" && e.type !== "text" && e.type !== "frame" && e.type !== "magicframe" && words(e));
  const loose = live.filter((e) => e.type === "text" && !(e.containerId && byId.has(e.containerId)) && words(e));
  const items = [...notes, ...loose].sort(byPlace);
  const where = (e: El) => (e.frameId && byId.has(e.frameId) ? e.frameId : "");
  const item = (e: El) => `- ${words(e)}${e.type === "text" ? "" : ` (${e.type === "rectangle" && e.backgroundColor && e.backgroundColor !== "transparent" ? "sticky note" : e.type})`}`;

  const out = [`# Canvas ${canvas} on ${bead}`, "", "Drawn in Yoke. canvas.png in this folder shows the layout; canvas.excalidraw is the scene itself.", ""];
  for (const f of frames) {
    const inside = items.filter((e) => where(e) === f.id);
    out.push(`## Frame: ${frameName(f)}`, "", ...(inside.length ? inside.map(item) : ["- (empty)"]), "");
  }
  const outside = items.filter((e) => !where(e));
  if (outside.length) out.push(frames.length ? "## Outside any frame" : "## On the canvas", "", ...outside.map(item), "");
  if (arrows.length) {
    out.push("## Arrows", "");
    for (const a of arrows) {
      const said = words(a);
      out.push(`- ${label(a.startBinding?.elementId)} → ${label(a.endBinding?.elementId)}${said ? ` (${said})` : ""}`);
    }
    out.push("");
  }
  const links = live.filter((e) => e.link);
  if (links.length) out.push("## Links", "", ...links.map((e) => `- ${words(e) || a(e.type)}: ${e.link}`), "");
  const images = live.filter((e) => e.type === "image");
  if (images.length) {
    out.push("## Images", "");
    for (const e of images) {
      const mime = (e.fileId && scene.files?.[e.fileId]?.mimeType) || "";
      const ext = mime.startsWith("image/") ? `.${mime.slice(6).replace("svg+xml", "svg").replace("jpeg", "jpg")}` : "";
      out.push(`- ${e.fileId ?? e.id}${ext}${e.frameId && byId.has(e.frameId) ? ` (in ${frameName(byId.get(e.frameId)!)})` : ""}, inside canvas.excalidraw`);
    }
    out.push("");
  }
  if (out.length === 4) out.push("The canvas has no text, arrows or images: see canvas.png.", "");
  return out.join("\n");
}
