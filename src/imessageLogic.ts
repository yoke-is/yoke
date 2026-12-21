/** Where a host message Yoke brought in from iMessage came from, as its mark says
 *  (`imessage_text` in src-tauri/src/chat.rs): when Plow says it was sent, in milliseconds, or null
 *  when the mark doesn't say. Null for any other message. */
export function imessageOrigin(text: string): { sent: number | null } | null {
  // The mark's JSON is one line; what it tells the lead follows it.
  const m = /<!--\s*yoke:imessage\s+(\{.*?\})[^\n]*?-->/.exec(text);
  if (!m) return null;
  try {
    const o = JSON.parse(m[1]) as { sent?: unknown };
    const at = typeof o.sent === "string" ? Date.parse(o.sent) : NaN;
    return { sent: Number.isFinite(at) ? at : null };
  } catch {
    return { sent: null };
  }
}

/** `text` without its iMessage mark: the words the host wrote. */
export function withoutImessageMark(text: string): string {
  return text.replace(/<!--\s*yoke:imessage\s+[\s\S]*?-->\n?/, "");
}
