// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardView, openBead, stopBoard } from "./board";
import type { Project } from "./logic";

// A guest's room: no folder, beads from the host's snapshot.
const room: Project = { id: "r1", name: "Shared project", folder: "", kitchen: { host: "the host's Mac", name: "kitchen" } };
const beads = [{ id: "demo-1", title: "Make the button blue", description: "Brand blue.", status: "open", issue_type: "task", priority: 1, assignee: null, labels: [], parent: null, dependencies: [], created_at: null, updated_at: null, closed_at: null }];

afterEach(() => stopBoard());

describe("a guest's board", () => {
  it("draws the host's snapshot and opens a card from it, asking the host for nothing more", async () => {
    const call = vi.fn(async (cmd: string) => (cmd === "beads_list" ? beads : Promise.reject({ kind: "host_only", message: "no" })));
    const el = boardView(room, call as never, true);
    await vi.waitFor(() => expect(el.textContent).toContain("Make the button blue"));
    expect(el.textContent).not.toContain("no folder yet");
    await openBead("demo-1");
    expect(el.querySelector(".drawer")?.textContent).toContain("Brand blue.");
    expect(call.mock.calls.map((c) => c[0])).not.toContain("bead_show");
  });

  it("opens a card asked for before the snapshot arrived, once it does", async () => {
    let give: (b: unknown) => void = () => {};
    const call = vi.fn(() => new Promise((r) => (give = r)));
    const el = boardView(room, call as never, true);
    await openBead("demo-1");
    expect(el.textContent).not.toContain("isn't in what the host has shared");
    give(beads);
    await vi.waitFor(() => expect(el.querySelector(".drawer")?.textContent).toContain("Brand blue."));
  });
});

describe("an in-progress card", () => {
  const working = { ...beads[0], id: "demo-2", title: "Wire the relay", status: "in_progress", assignee: "DROdio" };
  const draw = async () => {
    const call = vi.fn(async () => [working]);
    const el = boardView(room, call as never, true);
    await vi.waitFor(() => expect(el.querySelector('[data-bead="demo-2"]')).not.toBeNull());
    return el.querySelector<HTMLElement>('[data-bead="demo-2"]')!;
  };

  it("is marked in-progress", async () => {
    expect((await draw()).classList).toContain("in-progress");
  });

  // A card class that another stylesheet pins with `position: fixed` turns the card into a
  // window-sized overlay: the board once rendered as one beige card covering everything.
  it("carries no class that any stylesheet positions fixed", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const css = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? css(join(dir, e.name)) : e.name.endsWith(".css") ? [readFileSync(join(dir, e.name), "utf8")] : [],
      );
    const fixed = css(join(__dirname))
      .flatMap((text) => [...text.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)])
      .filter((m) => /position\s*:\s*fixed/.test(m[2]))
      .map((m) => m[1].trim());
    for (const cls of (await draw()).classList) {
      const token = new RegExp(`\\.${cls}(?![\\w-])`);
      expect(fixed.filter((sel) => token.test(sel)), `.${cls}`).toEqual([]);
    }
  });
});
