import { describe, expect, it } from "vitest";
import { notesParts, sectionKey } from "./whatsNewLogic";

describe("What's new notes", () => {
  it("splits the notes at their ### sections, with what comes first on its own", () => {
    const parts = notesParts("Intro line.\n\n### Agents and chat\n- **A:** one.\n\n### Fixes\n- Two.");
    expect(parts.map((p) => [p.section, p.body])).toEqual([
      [null, "Intro line."],
      ["Agents and chat", "- **A:** one."],
      ["Fixes", "- Two."],
    ]);
  });

  it("gives each bullet its demo, in order, and takes the comment out of the text", () => {
    const [p] = notesParts("### Agents\n- **One:** a. <!-- demo:agent-row -->\n- **Two:** no demo.\n1. **Three:** c.  <!--demo: prompt-card-->");
    expect(p.demos).toEqual(["agent-row", null, "prompt-card"]);
    expect(p.body).toBe("- **One:** a.\n- **Two:** no demo.\n1. **Three:** c.");
  });

  it("a demo on a line that continues a bullet is that bullet's", () => {
    const [p] = notesParts("### S\n- **One:** a\n  and more. <!-- demo:stop-bar -->\n- Two.");
    expect(p.demos).toEqual(["stop-bar", null]);
    expect(p.body).not.toContain("<!--");
  });

  it("other comments are hidden too, as on GitHub, and one before any bullet is dropped", () => {
    const [intro, s] = notesParts("<!-- demo:nothing --> Hello <!-- a note -->\n### S\n- One.");
    expect(intro).toEqual({ section: null, body: "Hello", demos: [] });
    expect(s.demos).toEqual([null]);
  });

  it("notes without sections or demos are one part, as before", () => {
    expect(notesParts("- **Faster.** Much.")).toEqual([{ section: null, body: "- **Faster.** Much.", demos: [null] }]);
  });

  it("names a section's banner from its title", () => {
    expect(sectionKey("Agents and chat")).toBe("agents-and-chat");
    expect(sectionKey("  1Password & .env  ")).toBe("1password-env");
  });
});
