import { describe, expect, it } from "vitest";
import { DEMO_MARK, notesParts, sectionKey } from "./whatsNewLogic";

const marks = (body: string) => [...body.matchAll(DEMO_MARK)].map((m) => m[1]);

describe("What's new notes", () => {
  it("splits the notes at their ### sections, with what comes first on its own", () => {
    const parts = notesParts("Intro line.\n\n### Agents and chat\n- **A:** one.\n\n### Fixes\n- Two.");
    expect(parts).toEqual([
      { section: null, body: "Intro line." },
      { section: "Agents and chat", body: "- **A:** one." },
      { section: "Fixes", body: "- Two." },
    ]);
  });

  it("turns each demo comment into a mark where it was", () => {
    const [p] = notesParts("### Agents\n- **One:** a. <!-- demo:agent-row -->\n- **Two:** none.\n1. **Three:** c.  <!--demo: prompt-card-->");
    expect(marks(p.body)).toEqual(["agent-row", "prompt-card"]);
    expect(p.body).toBe("- **One:** a. \uE000agent-row\uE001\n- **Two:** none.\n1. **Three:** c.  \uE000prompt-card\uE001");
  });

  it("hides every other comment, as GitHub does, even one across lines", () => {
    const [p] = notesParts("Hello <!-- a note -->\n<!-- one\nacross lines -->\n- One.");
    expect(p.body).toBe("Hello\n\n- One.");
  });

  it("a ### or a comment inside a code fence is no section", () => {
    const parts = notesParts("### S\n```\n### not a section\n```\n- One.");
    expect(parts.map((p) => p.section)).toEqual(["S"]);
  });

  it("mark characters already in the notes are dropped, so only demos make marks", () => {
    expect(notesParts("- a \uE000agent-row\uE001")[0].body).toBe("- a agent-row");
  });

  it("a demo comment on a ### line stays out of the section's title", () => {
    expect(notesParts("### Agents <!-- demo:agent-row -->\n- One.")[0].section).toBe("Agents");
  });

  it("names a section's banner from its title", () => {
    expect(sectionKey("Agents and chat")).toBe("agents-and-chat");
    expect(sectionKey("  1Password & .env  ")).toBe("1password-env");
  });
});
