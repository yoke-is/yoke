import { expect, it } from "vitest";
import cases from "../test-fixtures/message-words.json";
import { editableText, foldEdits, wordsOf } from "./editLogic";
import { canEdit, HOST, takePolled, turns, type ChatEvent } from "./thread";

const sent = (over: object = {}): ChatEvent => ({ type: "sent", id: "m1", at: 1, text: "Ship Monday\n\nAttached:\n- /tmp/a.txt", to: "p", label: "AP", ...over });
const edit = (text: string, at = 2): ChatEvent => ({ type: "edited", id: "m1", at, text });

for (const c of cases) it(`finds the words of a message: ${c.name}`, () => expect(wordsOf(c.text)).toBe(c.words));

it("shows the newest words with the files, and says when they were changed", () => {
  const other = sent({ id: "m2", text: "Other" });
  const events = [sent(), other, edit("Ship Tuesday"), edit("Ship Friday", 3)];
  const out = foldEdits(events);
  expect(out[0]).toEqual(sent({ text: "Ship Friday\n\nAttached:\n- /tmp/a.txt" }));
  expect(out[1]).toBe(other);
  expect(foldEdits(out)).toBe(out);
  expect(turns(out).map((t) => [t.id, t.edited])).toEqual([["m1", 3], ["m2", undefined]]);
});

it("puts an edit a poll brought into the message already held", () => {
  const held = { cursor: 1, events: [sent({ text: "Old" })] };
  const { copy } = takePolled(held, held, { events: [edit("New")], errors: [], cursor: 2, full: false });
  expect(copy).toEqual([sent({ text: "New" }), edit("New")]);
});

it("leaves a deleted message without words", () => {
  expect(foldEdits([sent({ text: "" }), edit("")])[0]).toEqual(sent({ text: "" }));
  expect(foldEdits([sent({ text: "" }), edit("Back")])[0]).toEqual(sent({ text: "" }));
});

it("offers an edit of one's own message to the agents only", () => {
  const may = (...events: ChatEvent[]) => canEdit(turns(events), HOST);
  expect(may(sent())).toBe(true);
  expect(may(sent(), { type: "reply", id: "m1", at: 2, file: "m1.md", seq: null, is_final: true, text: "Done" })).toBe(true);
  expect(may(sent({ author: { id: "u", name: "Sam", role: "guest" } }))).toBe(false);
  // One only for people, which no agent was given.
  expect(may(sent({ label: "" }))).toBe(false);
  expect(may(sent(), { type: "cancelled", id: "m1", at: 2 })).toBe(false);
  expect(may({ type: "steered", id: "s", at: 1, text: "stop", to: "p", label: "AP", cook: "ap", entered: true })).toBe(false);
  expect(may({ type: "bot", id: "b", at: 1, alias: "x", role: "me", from: "", text: "hi" })).toBe(false);
  expect(may(sent({ text: "<!-- yoke:imessage -->hi" }))).toBe(false);
  expect(editableText("One\n![a](data:image/png;base64,aGk=)\nTwo")).toBe(false);
});
