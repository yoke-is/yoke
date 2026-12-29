import { expect, it } from "vitest";
import { shareMentionTable } from "./itemShareMentionsLogic";

it("lists each agent under every name it goes by, with its kind, then each person with their photo", () => {
  expect(shareMentionTable(
    [{ names: ["dragon-7", "Dragon"], backend: "claude-opus" }, { names: ["kite"], backend: "something" }],
    [{ handle: "Mary", photo: "https://img.clerk.com/mary" }, { handle: "Mark" }, { handle: "dragon" }],
  )).toEqual([
    { name: "dragon-7", agent: "claude" },
    { name: "Dragon", agent: "claude" },
    { name: "kite", agent: "" },
    { name: "Mary", photo: "https://img.clerk.com/mary" },
    { name: "Mark" },
  ]);
});

it("sends a Hermes agent's name without a kind, as the shared page has no mark for it", () => {
  expect(shareMentionTable([{ names: ["Finch"], backend: "hermes" }], [])).toEqual([{ name: "Finch", agent: "" }]);
});
