import { describe, expect, it } from "vitest";
import { annotationScene, imageReactions, imageReference, REACTION_TEXT } from "./imageFeedbackLogic";
import { decodeReply, encodeReply } from "./replyLogic";
import { turns, type Author, type ChatEvent } from "./thread";

const message = { id: "m1", source: "reply|m1|m1.1.md", from: "AD", text: "Before and after.\n\n[Image: Before]\n\n[Image: After]" };
const host: Author = { name: "", role: "host" };
const guest: Author = { name: "Sam", role: "guest", id: "g1" };

function sent(id: string, text: string, image: number | null, author = host, source = message.source): ChatEvent {
  const context = image === null ? undefined : encodeReply(imageReference({ ...message, source }, image, "After"));
  return { type: "sent", id, at: Number(id.slice(1)), text, to: "p", label: "AD", ...(context ? { context } : {}), author } as ChatEvent;
}

describe("image references", () => {
  it("quote one image of a message, and survive the trip through a reply's context", () => {
    const ref = imageReference(message, 2, "After");
    expect(ref).toEqual({ ...message, image: 2, text: "[Image 2: After]" });
    expect(decodeReply(encodeReply(ref))).toEqual(ref);
  });

  it("reject a malformed image number in stored context", () => {
    const bad = encodeReply({ ...message, image: 2 }).replace('"image":2', '"image":"2"');
    expect(decodeReply(bad)).toBeNull();
  });
});

describe("image reactions", () => {
  it("count each person's latest reaction to that image only", () => {
    const events = [
      sent("s1", REACTION_TEXT.up, 2),
      sent("s2", REACTION_TEXT.down, 2),
      sent("s3", REACTION_TEXT.up, 2, guest),
      sent("s4", REACTION_TEXT.up, 1),
      sent("s5", REACTION_TEXT.up, 2, host, "reply|other|x.md"),
      sent("s6", "Make the button bigger", 2),
      sent("s7", REACTION_TEXT.up, null),
    ];
    expect(imageReactions(turns(events), message.source, 2, host)).toEqual({ up: 1, down: 1, mine: "down" });
    expect(imageReactions(turns(events), message.source, 2, guest)).toEqual({ up: 1, down: 1, mine: "up" });
    expect(imageReactions(turns(events), message.source, 1, guest)).toEqual({ up: 1, down: 0, mine: null });
  });

  it("keep apart guests the room knows only by name", () => {
    const ann: Author = { name: "Ann", role: "guest" };
    const bo: Author = { name: "Bo", role: "guest" };
    const events = [sent("s1", REACTION_TEXT.up, 2, ann), sent("s2", REACTION_TEXT.down, 2, bo)];
    expect(imageReactions(turns(events), message.source, 2, ann)).toEqual({ up: 1, down: 1, mine: "up" });
  });

  it("drop a reaction that was cancelled before it was answered", () => {
    const events = [sent("s1", REACTION_TEXT.up, 2), { type: "cancelled", id: "s1", at: 2 } as ChatEvent];
    expect(imageReactions(turns(events), message.source, 2, host)).toEqual({ up: 0, down: 0, mine: null });
  });
});

describe("annotation scene", () => {
  it("puts the image on a canvas as one locked picture, scaled to fit", () => {
    const data = "data:image/png;base64,iVBORw0KGgo=";
    const scene = JSON.parse(annotationScene(data, 1600, 400));
    expect(scene.type).toBe("excalidraw");
    expect(scene.elements).toHaveLength(1);
    const [el] = scene.elements;
    expect(el).toMatchObject({ type: "image", locked: true, isDeleted: false, width: 560, height: 140, status: "saved" });
    expect(scene.files[el.fileId]).toMatchObject({ id: el.fileId, mimeType: "image/png", dataURL: data });
    const other = JSON.parse(annotationScene("data:image/png;base64,iVBORw0KGgp=", 1600, 400));
    expect(other.elements[0].fileId).not.toBe(el.fileId);
  });
});

describe("reaction turns", () => {
  it("are a bare reaction quoting an image", async () => {
    const { isReaction } = await import("./imageFeedbackLogic");
    const [reaction, words, plain] = turns([sent("s1", REACTION_TEXT.up, 2), sent("s2", "Bigger, please", 2), sent("s3", REACTION_TEXT.up, null)]);
    expect([isReaction(reaction), isReaction(words), isReaction(plain)]).toEqual([true, false, false]);
  });
});
