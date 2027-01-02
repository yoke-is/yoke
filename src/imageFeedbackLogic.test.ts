import { describe, expect, it } from "vitest";
import { annotationScene, captionOption, chosenImage, imageReactions, imageReference, REACTION_TEXT, takenBack } from "./imageFeedbackLogic";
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

describe("options", () => {
  it("read an option's letter from the captions agents write", () => {
    expect(captionOption("Option B")).toEqual({ option: "B", rest: "" });
    expect(captionOption("option c: Compact rows")).toEqual({ option: "C", rest: "Compact rows" });
    expect(captionOption("B: Dark header")).toEqual({ option: "B", rest: "Dark header" });
    expect(captionOption("(A) Sidebar left")).toEqual({ option: "A", rest: "Sidebar left" });
    expect(captionOption("D. Wide cards")).toEqual({ option: "D", rest: "Wide cards" });
    expect(captionOption("A — Today's layout")).toEqual({ option: "A", rest: "Today's layout" });
    expect(captionOption("C")).toEqual({ option: "C", rest: "" });
    expect(captionOption("Option B, a darker header")).toEqual({ option: "B", rest: "a darker header" });
    expect(captionOption("Option C and a sidebar")).toEqual({ option: "C", rest: "and a sidebar" });
    expect(captionOption("Option B: like Option A, but darker")).toEqual({ option: "B", rest: "like Option A, but darker" });
    expect(captionOption("Option C (Option A with a sidebar)")).toEqual({ option: "C", rest: "(Option A with a sidebar)" });
    expect(captionOption("Option D: as A or B, but wider")).toEqual({ option: "D", rest: "as A or B, but wider" });
  });

  it("find no option in a caption that only starts with a capital, a word or a lower-case mark", () => {
    for (const alt of ["A photo of the Board", "After", "Before", "Options", "b: lower case", "(a) list mark", "Option Z", "Optional", "I", "", "E.g. the narrow window", "D.C. office map", "Option A vs Option B", "Option A and B side by side", "A/B split", "A, B and C", "option a or option b", "(A) vs (B)"]) {
      expect(captionOption(alt), alt).toBeNull();
    }
  });

  it("quote an option's image by its letter, which survives the trip through a reply's context", () => {
    const ref = imageReference(message, 3, "C: Compact rows");
    expect(ref).toEqual({ ...message, image: 3, option: "C", text: "[Option C, image 3: Compact rows]" });
    expect(decodeReply(encodeReply(ref))).toEqual(ref);
    expect(imageReference(message, 1, "Option A").text).toBe("[Option A, image 1]");
  });

  it("refuse a stored option that isn't one letter, or names no image", () => {
    const good = encodeReply(imageReference(message, 2, "Option B"));
    expect(decodeReply(good.replace('"option":"B"', '"option":"BB"'))).toBeNull();
    expect(decodeReply(good.replace('"option":"B"', '"option":"b"'))).toBeNull();
    expect(decodeReply(good.replace('"image":2,', ""))).toBeNull();
  });

  it("know the viewer's latest choice across a message's replies, not someone else's or another message's", () => {
    const choose = (id: string, alt: string, image: number, source: string, author = host, turn = "m1"): ChatEvent => {
      const context = encodeReply(imageReference({ ...message, id: turn, source }, image, alt));
      return { type: "sent", id, at: Number(id.slice(1)), text: `Option ${alt.slice(-1)}`, to: "p", label: "AD", context, author } as ChatEvent;
    };
    // Options A and B come in two replies of one answer.
    const a = "reply|m1|m1.md", b = "reply|m1|m1.1.md";
    expect(chosenImage(turns([choose("s1", "Option A", 1, a), choose("s2", "Option B", 1, b)]), "m1", host)).toEqual({ source: b, image: 1, option: "B" });
    expect(chosenImage(turns([choose("s1", "Option A", 1, a), choose("s2", "Option B", 1, b), choose("s3", "Option A", 1, a)]), "m1", host)).toEqual({ source: a, image: 1, option: "A" });
    const all = turns([choose("s1", "Option A", 1, a), choose("s2", "Option B", 1, b, guest), choose("s3", "Option C", 3, "reply|m2|m2.md", host, "m2")]);
    expect(chosenImage(all, "m1", host)).toEqual({ source: a, image: 1, option: "A" });
    expect(chosenImage(all, "m1", guest)).toEqual({ source: b, image: 1, option: "B" });
    expect(chosenImage(all, "m3", host)).toBeNull();
  });

  it("don't count a reaction or a typed reply about an option's image as choosing it", () => {
    const context = encodeReply(imageReference(message, 2, "Option B"));
    const all = turns([
      { type: "sent", id: "s1", at: 1, text: "👍", to: "p", label: "AD", context, author: host },
      { type: "sent", id: "s2", at: 2, text: "Make B's header darker", to: "p", label: "AD", context, author: host },
    ] as ChatEvent[]);
    expect(chosenImage(all, message.id, host)).toBeNull();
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

  it("drop only the reaction its sender took back, also after an agent answered it", () => {
    const answer = { type: "reply", id: "s1", at: 2, file: "s1.md", seq: null, is_final: true, text: "Noted." } as unknown as ChatEvent;
    const events = [sent("s1", "👍", 2), answer, sent("s2", "👍", 2, guest), sent("s3", "Took back my 👍", 2)];
    expect(imageReactions(turns(events), message.source, 2, host)).toEqual({ up: 1, down: 0, mine: null });
    const [first, theirs] = turns(events);
    expect([takenBack(turns(events), first), takenBack(turns(events), theirs)]).toEqual([true, false]);
    // Reacting again counts again, and the first one stays taken back.
    const again = [...events, sent("s4", "👎", 2)];
    expect(imageReactions(turns(again), message.source, 2, host)).toEqual({ up: 1, down: 1, mine: "down" });
    expect(turns(again).map((t) => takenBack(turns(again), t))).toEqual([true, false, false, false]);
  });

  it("stand when taking one back named another image or never went", () => {
    const refused = { type: "delivery", id: "s2", at: 3, attempt: 1, state: "refused" } as unknown as ChatEvent;
    const all = [turns([sent("s1", "👍", 2), sent("s2", "Took back my 👍", 1)]), turns([sent("s1", "👍", 2), sent("s2", "Took back my 👍", 2), refused])];
    for (const t of all) {
      expect(imageReactions(t, message.source, 2, host)).toEqual({ up: 1, down: 0, mine: "up" });
      expect(takenBack(t, t[0])).toBe(false);
    }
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
  it("are a bare reaction quoting an image, or one taken back", async () => {
    const { isReaction } = await import("./imageFeedbackLogic");
    const [reaction, words, plain, back] = turns([sent("s1", REACTION_TEXT.up, 2), sent("s2", "Bigger, please", 2), sent("s3", REACTION_TEXT.up, null), sent("s4", "Took back my 👎", 2)]);
    expect([isReaction(reaction), isReaction(words), isReaction(plain), isReaction(back)]).toEqual([true, false, false, true]);
  });
});
