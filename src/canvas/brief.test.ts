import { describe, expect, it } from "vitest";
import { canvasBrief, forAgents, hasDrawing } from "./brief";

const scene = {
  type: "excalidraw",
  elements: [
    { id: "f1", type: "frame", name: "Sign-in flow" },
    { id: "r1", type: "rectangle", x: 0, y: 0, frameId: "f1", backgroundColor: "#ffec99", boundElements: [{ id: "t1", type: "text" }] },
    { id: "t1", type: "text", text: "Email\nfield", containerId: "r1", frameId: "f1" },
    { id: "e1", type: "ellipse", x: 0, y: 200, frameId: "f1", boundElements: [{ id: "t2", type: "text" }], link: "https://example.com/spec" },
    { id: "t2", type: "text", text: "Send code", containerId: "e1", frameId: "f1" },
    { id: "a1", type: "arrow", startBinding: { elementId: "r1" }, endBinding: { elementId: "e1" }, boundElements: [{ id: "t3", type: "text" }] },
    { id: "t3", type: "text", text: "on submit", containerId: "a1" },
    { id: "a2", type: "arrow", startBinding: { elementId: "e1" }, endBinding: { elementId: "f2" } },
    { id: "f2", type: "frame", name: null },
    { id: "t4", type: "text", text: "Ship by Friday" },
    { id: "i1", type: "image", fileId: "abc123", frameId: "f1" },
    { id: "gone", type: "text", text: "erased", isDeleted: true },
    { id: "plain", type: "rectangle" },
  ],
  files: { abc123: { mimeType: "image/png" } },
};

describe("a canvas's brief for agents", () => {
  it("lists frames, the text in each, arrows as edges, links and images", () => {
    expect(canvasBrief(JSON.stringify(scene), "yoke-1", "c1")).toBe(
      [
        "# Canvas c1 on yoke-1",
        "",
        "Drawn in Yoke. canvas.png in this folder shows the layout; canvas.excalidraw is the scene itself.",
        "",
        "## Frame: Sign-in flow",
        "",
        "- Email field (sticky note)",
        "- Send code (ellipse)",
        "",
        "## Frame: Untitled frame",
        "",
        "- (empty)",
        "",
        "## Outside any frame",
        "",
        "- Ship by Friday",
        "",
        "## Arrows",
        "",
        "- Email field → Send code (on submit)",
        "- Send code → Untitled frame",
        "",
        "## Links",
        "",
        "- Send code: https://example.com/spec",
        "",
        "## Images",
        "",
        "- abc123.png (in Sign-in flow), inside canvas.excalidraw",
        "",
      ].join("\n"),
    );
  });

  it("lists items top to bottom, then left to right, whatever order they were drawn in", () => {
    const at = (id: string, x: number, y: number) => ({ id, type: "text", text: id, x, y });
    const s = JSON.stringify({ elements: [at("third", 0, 50), at("second", 90, 0), at("first", 10, 0)] });
    expect(canvasBrief(s, "b", "c")).toContain("- first\n- second\n- third\n");
  });

  it("knows a blank canvas from one with something drawn", () => {
    expect(hasDrawing(JSON.stringify(scene))).toBe(true);
    expect(hasDrawing('{"type":"excalidraw","elements":[]}')).toBe(false);
    expect(hasDrawing(JSON.stringify({ elements: [{ id: "x", type: "text", isDeleted: true }] }))).toBe(false);
    expect(hasDrawing("")).toBe(false);
  });

  it("leaves out an image picked but never placed, and refuses one on the canvas with no data", () => {
    const image = (width: number, height: number) => ({ id: `${width}x${height}`, type: "image", fileId: "big", width, height });
    const unplaced = image(0, 0), shape = { id: "r", type: "rectangle", width: 0, height: 0 };
    expect(JSON.parse(forAgents(JSON.stringify({ type: "excalidraw", elements: [unplaced, shape] })))).toEqual({ type: "excalidraw", elements: [shape] });
    expect(hasDrawing(JSON.stringify({ elements: [unplaced] }))).toBe(false);
    for (const seen of [image(0, 5), image(5, 0)]) expect(() => forAgents(JSON.stringify({ elements: [seen] }))).toThrow(expect.objectContaining({ kind: "image" }));
  });

  it("gives agents the data of the images on the canvas only, not of one never placed or deleted", () => {
    const image = (id: string, fileId: string, size: number, isDeleted = false) => ({ id, type: "image", fileId, width: size, height: size, isDeleted });
    const files = Object.fromEntries(["on", "picked", "deleted", "both"].map((id) => [id, { id, dataURL: `data:${id}` }]));
    const elements = [image("a", "on", 5), image("b", "picked", 0), image("c", "deleted", 5, true), image("d", "both", 0), image("e", "both", 5)];
    expect(JSON.parse(forAgents(JSON.stringify({ elements, files }))).files).toEqual({ on: files.on, both: files.both });
  });

  it("says when there are no words to give, and refuses what isn't a scene", () => {
    const shapes = JSON.stringify({ elements: [{ id: "r", type: "rectangle" }] });
    expect(canvasBrief(shapes, "b", "c")).toContain("The canvas has no text, arrows or images: see canvas.png.");
    expect(canvasBrief("not json", "b", "c")).toBeNull();
    expect(canvasBrief("{}", "b", "c")).toBeNull();
  });
});
