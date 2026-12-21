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

it("leaves out a long run with no spaces beside the id rather than cutting into it", async () => {
  const { beadMentions } = await import("./thread");
  const snippet = (text: string) =>
    beadMentions([{ id: "m1", at: 1, text, label: "AD", author: { kind: "host", id: "h", name: "Sam", role: "host" }, replies: [] } as never], "demo-1")[0].snippet;
  const path = "/Users/sam/Projects/app/" + "nested/".repeat(20) + "build.log";
  const url = "https://example.com/" + "a".repeat(150);
  // The words cut to the id itself; the row's expand control shows the whole message.
  expect(snippet(`${path} demo-1 ${url}`)).toBe("…demo-1…");
  expect(snippet(`see ${path} demo-1 ${url}`)).toBe("…demo-1…");
  // A run that fits keeps its place beside the id, whole.
  expect(snippet(`see build.log demo-1 at ${url}`)).toBe("see build.log demo-1 at…");
});
