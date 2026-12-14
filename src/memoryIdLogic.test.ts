import { describe, expect, it } from "vitest";
import { memoryDetail, memoryId, withMemoryKeys, type MemoryIdentity } from "./memoryIdLogic";
import { splitMemoryKeys } from "./memoryLogic";

const saved: MemoryIdentity = { project: "p1", source: "saved", storageId: "site-matches-app" };

describe("compact memory identities", () => {
  it("uses a compact alphanumeric label without exposing the storage key", () => {
    expect(memoryId(saved)).toMatch(/^mem-[a-z0-9]{8}$/);
    expect(memoryId(saved)).toBe("mem-or1ei10c");
    expect(memoryId({ ...saved, storageId: "café-规则" })).toBe("mem-0fmi67d1");
    expect(memoryId(saved)).not.toContain(saved.storageId);
    expect(memoryId({ ...saved })).toBe(memoryId(saved));
  });

  it("keeps the label when text, title or the project's display name changes", () => {
    const before = { ...saved, text: "Old text", title: "Old title", projectName: "Before" };
    const after = { ...before, text: "Updated text", title: "New title", projectName: "After" };
    expect(memoryId(before)).toBe(memoryId(after));
  });

  it("keeps saved keys and Sparkle ids in distinct project/store namespaces", () => {
    expect(new Set([
      memoryId(saved),
      memoryId({ ...saved, source: "sparkle" }),
      memoryId({ ...saved, project: "p2" }),
      memoryId({ ...saved, storageId: "another-key" }),
    ]).size).toBe(4);
    expect(memoryId({ project: "a", source: "saved", storageId: "b\u0000c" }))
      .not.toBe(memoryId({ project: "a\u0000b", source: "saved", storageId: "c" }));
  });

  it("resolves the Concierge's existing mem:KEY syntax to the same identity", () => {
    const run = splitMemoryKeys("Saved as mem:site-matches-app.").find((r) => r.key)!;
    expect(run.key).toBe(saved.storageId);
    expect(memoryId({ ...saved, storageId: run.key! })).toBe(memoryId(saved));
  });

  it("retains the complete key and text for detail surfaces", () => {
    expect(memoryDetail(saved, "Keep the site aligned with the app")).toBe(
      `${memoryId(saved)}\nsite-matches-app\nKeep the site aligned with the app`,
    );
  });

  it("does not collapse nearby keys into a shared label", () => {
    const labels = Array.from({ length: 2000 }, (_, n) => memoryId({ ...saved, storageId: `rule-${n}` }));
    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe("a person's compact memory ids, for agents", () => {
  it("expands a compact id the project's saved memories know to the key agents can look up", () => {
    expect(withMemoryKeys("See mem-or1ei10c, and mem-zzzzzzzz.", "p1", ["site-matches-app", "other"])).toBe("See mem-site-matches-app, and mem-zzzzzzzz.");
    // Another project's compact id for the same key is a different id.
    expect(withMemoryKeys("mem-or1ei10c", "p2", ["site-matches-app"])).toBe("mem-or1ei10c");
    // A key that already looks like a compact id stays as it is.
    expect(withMemoryKeys("mem-or1ei10c", "p1", ["site-matches-app", "or1ei10c"])).toBe("mem-or1ei10c");
    expect(withMemoryKeys("mem-or1ei10cx, xmem-or1ei10c, mem-or1ei10c.md", "p1", ["site-matches-app"])).toBe("mem-or1ei10cx, xmem-or1ei10c, mem-or1ei10c.md");
    expect(withMemoryKeys("Follow mem-or1ei10c.", "p1", ["site-matches-app"])).toBe("Follow mem-site-matches-app.");
  });
});
