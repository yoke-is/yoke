import { describe, expect, it } from "vitest";
import { adding, withAttachments } from "./attachLogic";

describe("attachments in a message", () => {
  it("leave a message without them as typed", () => {
    expect(withAttachments("hi  ", [])).toBe("hi  ");
  });

  it("make the whole message when there are no words", () => {
    expect(withAttachments("  ", [{ path: "/tmp/yoke-shots/Drawing-1.png", name: "Drawing-1.png" }])).toBe("Attached:\n- /tmp/yoke-shots/Drawing-1.png");
  });

  it("follow the words, one path a line, so an agent can open each", () => {
    expect(withAttachments("Why is this red?\n", [{ path: "/tmp/yoke-shots/Screenshot-1.png", name: "Screenshot-1.png" }, { path: "/Users/me/log.txt", name: "log.txt" }])).toBe(
      "Why is this red?\n\nAttached:\n- /tmp/yoke-shots/Screenshot-1.png\n- /Users/me/log.txt",
    );
  });

  it("aren't added twice", () => {
    const a = { path: "/a", name: "a" };
    expect(adding(adding([], a), a)).toEqual([a]);
  });
});


it("persists an image alongside the path agents can read", () => {
  const image = "data:image/png;base64,aGVsbG8=";
  expect(withAttachments("A?", [{ path: "/tmp/a.png", name: "Option A", image }])).toContain(`![Option A](${image})`);
});
