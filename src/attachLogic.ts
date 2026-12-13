// What attachments add to a message, apart from the DOM.

export interface Attachment {
  /** Where the project's agents can read it. */
  path: string;
  name: string;
  /** A small picture of an image, as a data URL; absent for other files. */
  thumb?: string;
}

/** The message as sent: the person's words (if any), then each attachment's path on a line of its own. */
export function withAttachments(text: string, files: Attachment[]): string {
  if (!files.length) return text;
  const list = `Attached:\n${files.map((f) => `- ${f.path}`).join("\n")}`;
  return text.trim() ? `${text.trimEnd()}\n\n${list}` : list;
}

/** Add `f` unless the same path is already attached. */
export function adding(files: Attachment[], f: Attachment): Attachment[] {
  return files.some((x) => x.path === f.path) ? files : [...files, f];
}
