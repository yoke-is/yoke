import { describe, expect, it } from "vitest";
import { parseMarkdown } from "./markdown";
import { withPastes } from "./pasteLogic";
import { adding, isCapturedScreenshot, sentAttachments, withAttachments } from "./attachLogic";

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


it("carries an invited person's text file whole and named, before the pictures", () => {
  const image = "data:image/png;base64,aGVsbG8=";
  const sent = withAttachments("Read this", [{ name: "shot.png", thumb: image, image }, { name: "plan.md", text: "# Plan\n\n- one" }]);
  expect(sent).toBe(`Read this\n\n\`\`\`pasted plan.md\n# Plan\n\n- one\n\`\`\`\n\n![shot.png](${image})`);
  expect(parseMarkdown(sent)[1]).toEqual({ kind: "code", lang: "pasted", name: "plan.md", text: "# Plan\n\n- one" });
});

it("persists an image alongside the path agents can read", () => {
  const image = "data:image/png;base64,aGVsbG8=";
  expect(withAttachments("A?", [{ path: "/tmp/a.png", name: "Option A", image }])).toContain(`![Option A](${image})`);
});

it("keeps sketch note punctuation inside one image caption",()=>{
 const text=withAttachments("Review",[{path:"/tmp/Sketch-1.png",name:"] (https://example.test)\n```\n[change]",image:"data:image/png;base64,YQ=="}]);
 const blocks=parseMarkdown(text);const images=blocks.filter(block=>block.kind==="image");
 expect(images).toHaveLength(1);expect(blocks.some(block=>block.kind==="code")).toBe(false);
 expect(images[0]).toMatchObject({src:"data:image/png;base64,YQ=="});
});

describe("a sent message's attachments", () => {
  const png = "data:image/png;base64,aGVsbG8=";
  const page = "data:image/png;base64,UERG";
  const sent = (text: string, files: Parameters<typeof withAttachments>[1]) => sentAttachments(withAttachments(text, files));

  it("are split from the words, each file with the picture kept of it", () => {
    expect(sent("Look at these", [
      { path: "/Users/me/shot.png", name: "shot.png", image: png },
      { path: "/Users/me/notes.txt", name: "notes.txt" },
      { path: "/Users/me/Q3 report.pdf", name: "Q3 report.pdf", image: page },
    ])).toEqual({
      body: "Look at these",
      files: [
        { path: "/Users/me/shot.png", name: "shot.png", picture: png, pdf: false },
        { path: "/Users/me/notes.txt", name: "notes.txt", pdf: false },
        { path: "/Users/me/Q3 report.pdf", name: "Q3 report.pdf", picture: page, pdf: true },
      ],
    });
  });

  it("keep their order in a message that is only attachments, and a sketch's note as its name", () => {
    expect(sent("", [
      { path: "/tmp/yoke-shots/Sketch-1.png", name: "Make this blue", image: png },
      { path: "/tmp/yoke-shots/Sketch-1.excalidraw", name: "Sketch-1.excalidraw" },
    ])).toEqual({
      body: "",
      files: [
        { path: "/tmp/yoke-shots/Sketch-1.png", name: "Make this blue", picture: png, pdf: false },
        { path: "/tmp/yoke-shots/Sketch-1.excalidraw", name: "Sketch-1.excalidraw", pdf: false },
      ],
    });
  });

  it("name a copy on another Mac as the person's file, and match a thread's image reference", () => {
    const ref = "yoke-image:01J.5.0.1200.640.480";
    const text = "Q?\n\nAttached:\n- /tmp/yoke-attach-01JCDE5Z8V3K6Q9W2X4Y7T0ABC-Q3_report.pdf\n\n![Q3 report.pdf](" + ref + ")";
    expect(sentAttachments(text)?.files).toEqual([
      { path: "/tmp/yoke-attach-01JCDE5Z8V3K6Q9W2X4Y7T0ABC-Q3_report.pdf", name: "Q3_report.pdf", picture: ref, pdf: true },
    ]);
  });

  it("recognizes local captures and their remote copies without treating an uploaded image as a capture", () => {
    const name = "Screenshot-01JCDE5Z8V3K6Q9W2X4Y7T0ABC.png";
    const paths = [
      `/private/var/folders/example/T/yoke-shots/${name}`,
      `/tmp/yoke-attach-01JCDE5Z8V3K6Q9W2X4Y7T0ABC-${name}`,
      `/Users/me/Pictures/${name}`,
      "/tmp/yoke-shots/Drawing-01JCDE5Z8V3K6Q9W2X4Y7T0ABC.png",
    ];
    const files = sent("", paths.map((path) => ({ path, name: path.split("/").at(-1)!, image: png })))!.files;
    expect(files.map(isCapturedScreenshot)).toEqual([true, true, false, false]);
    expect(isCapturedScreenshot({ name, path: paths[0], pdf: false })).toBe(false);
  });

  it("keep a picture that names no file as a file of its own", () => {
    const text = "Attached:\n- /Users/me/notes.txt\n\n![Before](" + png + ")";
    expect(sentAttachments(text)?.files).toEqual([
      { path: "/Users/me/notes.txt", name: "notes.txt", pdf: false },
      { name: "Before", picture: png, pdf: false },
    ]);
  });

  it("follow a long paste, which stays with the words", () => {
    const words = withPastes("See the log", ["line 1\nline 2"]);
    const split = sent(words, [{ path: "/Users/me/shot.png", name: "shot.png", image: png }]);
    expect(split?.body).toBe(words);
    expect(split?.files).toEqual([{ path: "/Users/me/shot.png", name: "shot.png", picture: png, pdf: false }]);
  });

  it("leave any other message alone", () => {
    for (const text of [
      "No attachments here",
      "Attached:\nnot a list",
      "Attached:\n- relative/path.png",
      "Attached:\n- /a.png\n\nand then more words",
      "Words right above\nAttached:\n- /a.png",
    ]) expect(sentAttachments(text), text).toBeNull();
  });
});
