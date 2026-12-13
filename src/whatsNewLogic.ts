// Release notes as What's new shows them: split into their `###` sections (each gets a banner),
// with each bullet's demo, named by a comment at the end of the bullet that GitHub's release
// page doesn't show: `- **One line per agent:** … <!-- demo:agent-row -->`.

export type NotesPart = {
  /** The section's title, or null for what comes before the first `###`. */
  section: string | null;
  /**
   * The part's Markdown, without comments; each demo comment is a mark instead (DEMO_MARK),
   * which renders as text inside its bullet, where the view finds it and takes it out.
   */
  body: string;
};

/** A demo's mark in a part's body: private-use characters around its id. */
export const DEMO_MARK = /\uE000([a-z0-9][a-z0-9-]*)\uE001/g;

const SECTION = /^\s{0,3}###\s+(.*?)(?:\s+#+)?\s*$/;
const FENCE = /^\s*(```|~~~)/;
const DEMO = /<!--\s*demo:\s*([a-z0-9][a-z0-9-]*)\s*-->/g;
const COMMENT = /[ \t]*<!--[\s\S]*?-->/g;

export function notesParts(notes: string): NotesPart[] {
  // Comments go before anything else, as on GitHub, even across lines; a demo's leaves its mark.
  const text = notes
    .replace(/\r\n?/g, "\n")
    .replace(/[\uE000\uE001]/g, "")
    .replace(DEMO, "\uE000$1\uE001")
    .replace(COMMENT, "");
  const parts: NotesPart[] = [];
  let section: string | null = null;
  let lines: string[] = [];
  let fence: string | null = null;
  const done = () => {
    const body = lines.join("\n").trim();
    if (section !== null || body) parts.push({ section, body });
  };
  for (const line of text.split("\n")) {
    const f = FENCE.exec(line)?.[1];
    if (f && (fence === null || f === fence)) fence = fence === null ? f : null;
    const heading = fence === null ? SECTION.exec(line) : null;
    if (heading) {
      done();
      // A demo is a bullet's, never a heading's.
      section = (heading[1] ?? "").replace(DEMO_MARK, "").trim();
      lines = [];
      continue;
    }
    lines.push(line);
  }
  done();
  return parts;
}

/** A section title as a key for its banner: "Agents and chat" → "agents-and-chat". */
export function sectionKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}
