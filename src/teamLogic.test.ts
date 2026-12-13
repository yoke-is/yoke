import { describe, expect, it } from "vitest";
import type { Project } from "./logic";
import { confirmText, offerText, projectsKey, sharer, undoHint, type ProjectAction } from "./teamLogic";

const p = (id: string, name: string, kitchen: string, folder = `/p/${id}`): Project => ({ id, name, folder, kitchen: { host: "local", name: kitchen } });
const all = [p("y", "Yoke", "yoke"), p("d", "DROdio", "yoke", "/Users/me/Projects/drodio-website"), p("s", "Site", "site")];

describe("own team words", () => {
  it("name the project it shares with, or the kitchen when no project uses it", () => {
    expect(sharer(all[1], all)).toBe("Yoke");
    expect(sharer(p("x", "X", "lost"), all)).toBe("lost");
    expect(offerText(all[1], all)).toBe("DROdio shares Yoke's Concierge. With its own, it gets its own agents, beads and thread.");
  });

  it("say in the confirm what starts, where, and what stays", () => {
    expect(confirmText(all[1], all)).toBe(
      "This starts a new Concierge for DROdio in /Users/me/Projects/drodio-website, and sets up beads there if it has none. Your thread stays. Work already filed in Yoke's beads stays there.",
    );
  });

  it("say what Undo does for each kind", () => {
    const own: ProjectAction = { id: "a", at: 0, project: "d", kind: "own_team", summary: "", before: { host: "local", name: "yoke" }, after: { host: "local", name: "drodio-website" }, undone: false };
    expect(undoHint(own, all)).toBe("Undo moves it back to Yoke's Concierge. The new one keeps running.");
    expect(undoHint({ ...own, kind: "added", before: undefined }, all)).toBe("Undo removes it from Yoke. Its folder, Concierge and beads stay.");
  });
});

describe("projectsKey", () => {
  it("changes when a project's kitchen changes or a project comes or goes, not on a rename", () => {
    const k = projectsKey(all);
    expect(projectsKey(all.map((x) => ({ ...x, name: `${x.name}!` })))).toBe(k);
    expect(projectsKey(all.map((x) => (x.id === "d" ? { ...x, kitchen: { host: "local", name: "drodio" } } : x)))).not.toBe(k);
    expect(projectsKey(all.slice(1))).not.toBe(k);
  });
});
