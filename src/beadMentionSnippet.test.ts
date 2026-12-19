import { expect, it } from "vitest";

// The excerpt a chat message about a card is cut to.
it("cuts a snippet between words, so a message id at either end is whole or left out", async () => {
  const { beadMentions } = await import("./thread");
  const id = "msg-01MA2CSVRDAWBZXA3Z73HBXX4N";
  const ids = (snippet: string) => snippet.match(/\S*sg-01MA\S*/g) ?? [];
  // The 40 characters before demo-1 and the 110 after its start land at every point of an id.
  for (let gap = 0; gap <= 80; gap++) {
    const between = "y".repeat(gap % 5) + " so".repeat(Math.floor(gap / 5));
    const text = `${"word ".repeat(12)}answers ${id} ${between} then demo-1 ${"z".repeat(gap % 7)} is next, and ${id} again ${"tail ".repeat(20)}`;
    const [found] = beadMentions([{ id: "m1", at: 1, text, label: "AD", author: { kind: "host", id: "h", name: "Sam", role: "host" }, replies: [] } as never], "demo-1");
    expect(found.snippet).toContain("demo-1");
    for (const seen of ids(found.snippet)) expect(seen.replace(/^…/, "").replace(/[^\w-]+$/, "")).toBe(id);
  }
});
