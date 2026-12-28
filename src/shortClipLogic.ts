// Recording a short: what the dialog offers and what it says about each way a recording ends.

/** The lengths the Mac records, in seconds (`short_clip::LENGTHS`). */
export const CLIP_LENGTHS = [15, 30, 60] as const;
export type ClipLength = (typeof CLIP_LENGTHS)[number];

/** Each site's own upload page, opened in the person's browser, where they sign in and post. */
export const UPLOAD_PAGES = [
  { label: "Open YouTube upload", site: "YouTube", url: "https://www.youtube.com/upload" },
  { label: "Open TikTok upload", site: "TikTok", url: "https://www.tiktok.com/upload" },
] as const;

export type ClipEnd =
  | { kind: "made"; path: string }
  | { kind: "stopped" }
  | { kind: "screen-denied" }
  | { kind: "paused" }
  | { kind: "failed" };

/** How a recording ended, from `short_clip_record`'s answer (a path or null) or its error. */
export function clipEnd(answer: string | null, error?: unknown): ClipEnd {
  if (error !== undefined) {
    const kind = error && typeof error === "object" && "kind" in error ? String((error as { kind: unknown }).kind) : "";
    if (kind === "screen-denied") return { kind: "screen-denied" };
    if (kind === "stopped") return { kind: "paused" };
    return { kind: "failed" };
  }
  return answer ? { kind: "made", path: answer } : { kind: "stopped" };
}

/** The file's name, as the dialog shows it. */
export const clipName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** What the dialog says once a recording ends. */
export function clipMessage(end: ClipEnd): string {
  switch (end.kind) {
    case "made":
      return `Your short is ready: ${clipName(end.path)}. Upload it on YouTube or TikTok, signed in there as yourself. Yoke doesn't sign in to them or post for you.`;
    case "stopped":
      return "Everything was stopped, so the recording ended. Nothing was kept.";
    case "screen-denied":
      return "Yoke needs Screen Recording to record a short. Turn it on in System Settings, then try again.";
    case "paused":
      return "Resume Yoke to record a short.";
    case "failed":
      return "Couldn't record the short. Try again.";
  }
}
