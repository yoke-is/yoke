/** The most a small JSON request body may hold: every route here takes a few short fields. */
export const MAX_JSON_BYTES = 16 * 1024;

/**
 * A request's JSON body, read only up to `limit` bytes, so one huge body can't fill a Worker's or
 * a room's memory. A body declared or found longer stops being read there and gets a 413 to
 * return as is. `body` is null when there is none or it isn't JSON, as a JSON read that
 * swallowed its error gave before, and also when it isn't valid UTF-8 (which that read let
 * through with replacement characters).
 */
export async function jsonWithin<T>(request: Request, limit = MAX_JSON_BYTES): Promise<{ body: T | null } | Response> {
  const read = await textWithin(request, limit);
  if (read instanceof Response) return read;
  try {
    return { body: read.text === null ? null : JSON.parse(read.text) as T };
  } catch {
    return { body: null };
  }
}

/** The same bounded read, before any parsing: `text` is null without a body, or when it isn't UTF-8. */
export async function textWithin(request: Request, limit: number): Promise<{ text: string | null } | Response> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) {
    void request.body?.cancel().catch(() => {});
    return tooLarge();
  }
  const reader = request.body?.getReader();
  if (!reader) return { text: null };
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let size = 0, text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) return tooLarge();
      text += decoder.decode(value, { stream: true });
    }
    return { text: text + decoder.decode() };
  } catch {
    return { text: null };
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/** Whether a socket's first frame is longer than a sign-in, also a few short fields, may be. A string's
 *  UTF-16 length never exceeds its UTF-8 size, so one too long by it is too large. */
export function pastSignIn(message: string | ArrayBuffer): boolean {
  return (typeof message === "string" ? message.length : message.byteLength) > MAX_JSON_BYTES;
}

/** A request's body when it is exactly `size` bytes long, else null. Never reads more than that. */
export async function bytesExactly(request: Request, size: number): Promise<Uint8Array | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(size);
  let at = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return at === size ? bytes : null;
      if (at + value.length > size) return null;
      bytes.set(value, at);
      at += value.length;
    }
  } catch {
    return null;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function tooLarge(): Response {
  return Response.json({ error: "body_too_large" }, { status: 413, headers: { "cache-control": "no-store" } });
}
