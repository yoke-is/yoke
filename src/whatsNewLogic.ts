// Release notes as What's new shows them: split into its `###` sections (each gets a banner),
// with each bullet's demo, named by a comment at the end of the bullet that GitHub's release
// page doesn't show: `- **One line per agent:** … <!-- demo:agent-row -->`.

export type NotesPart = {
  /** The section's title, or null for what comes before the first `###`. */
  section: string | null;
  /** The part's Markdown, with the comments taken out. */
  body: string;
  /** Each bullet's demo id, in the order the bullets come; null for a bullet without one. */
  demos: (string | null)[];
};

const SECTION = /^\s{0,3}###\s+(.*?)(?:\s+#+)?\s*$/;
const BULLET = /^\s*(?:[-*+]|\d{1,9}[.)])\s+/;
const DEMO = /<!--\s*demo:\s*([a-z0-9][a-z0-9-]*)\s*-->/;
const COMMENT = /\s*<!--.*?-->/g;

export function notesParts(notes: string): NotesPart[] {
  const parts: NotesPart[] = [];
  let part: NotesPart & { lines: string[] } = { section: null, body: "", demos: [], lines: [] };
  const done = () => {
    const body = part.lines.join("\n").trim();
    if (part.section !== null || body) parts.push({ section: part.section, body, demos: part.demos });
  };
  for (const line of notes.replace(/\r\n?/g, "\n").split("\n")) {
    const heading = SECTION.exec(line);
    if (heading) {
      done();
      part = { section: heading[1] ?? "", body: "", demos: [], lines: [] };
      continue;
    }
    if (BULLET.test(line)) part.demos.push(null);
    // A demo belongs to the bullet it follows, on the bullet's line or a line continuing it.
    const demo = DEMO.exec(line)?.[1];
    if (demo && part.demos.length) part.demos[part.demos.length - 1] = demo;
    part.lines.push(line.replace(COMMENT, ""));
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
