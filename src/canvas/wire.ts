import type { Part } from "./canvasSync";
import type { Cursor, Seen } from "./presence";

// The native transport enforces these same bounds in canvas_room.rs.
export const PART_CHARS = 160_000;
export const MAX_BYTES = 1024 * 1024;
const PARTS_MAX = Math.ceil(Math.ceil(MAX_BYTES / 3) * 4 / PART_CHARS);
const beadId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const canvasId = /^[a-z0-9][a-z0-9-]{0,39}$/;
const messageId = /^[a-zA-Z0-9_-]{1,40}$/;
const elementId = /^[a-zA-Z0-9_-]{1,64}$/;

function isCanvasDoc(doc: string): boolean {
  const [bead, canvas, extra] = doc.split("/");
  return extra === undefined && canvas !== undefined && beadId.test(bead) && canvasId.test(canvas);
}

export function isCanvasPart(value: unknown): value is Part {
  if (!value || typeof value !== "object") return false;
  const { doc, op, id, part, parts, data } = value as Partial<Part>;
  return typeof doc === "string" && (op === "list"
    ? beadId.test(doc)
    : (op === "sync1" || op === "sync2" || op === "update") && isCanvasDoc(doc))
    && typeof id === "string" && messageId.test(id)
    && typeof part === "number" && Number.isInteger(part) && part >= 0
    && typeof parts === "number" && Number.isInteger(parts) && part < parts && parts <= PARTS_MAX
    && typeof data === "string" && data.length <= PART_CHARS && data.length % 4 === 0
    && /^[a-zA-Z0-9+/]*={0,2}$/.test(data);
}

export function isCanvasCursor(value: unknown): value is Cursor {
  if (!value || typeof value !== "object") return false;
  const { doc, x, y, sel } = value as Partial<Cursor>;
  return (doc === null || (typeof doc === "string" && isCanvasDoc(doc)))
    && Number.isFinite(x) && Number.isFinite(y)
    && Array.isArray(sel) && sel.length <= 500 && sel.every(id => typeof id === "string" && elementId.test(id));
}

export function isCanvasCursorFromHost(value: unknown): value is Seen {
  if (!value || typeof value !== "object") return false;
  const { from, name, cursor } = value as Partial<Seen>;
  return typeof from === "string" && from.length > 0 && typeof name === "string" && isCanvasCursor(cursor);
}
