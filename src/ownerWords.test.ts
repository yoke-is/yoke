import { expect, it } from "vitest";
import { ownerWords } from "./ownerWords";

it("calls the owner by name, at the start of a sentence, inside one and as whose something is", () => {
  expect(ownerWords("The project owner's Mac keeps the file.", "Marlow")).toBe("Marlow's Mac keeps the file.");
  expect(ownerWords("The owner removed you. Ask the owner for a new link.", "Marlow")).toBe("Marlow removed you. Ask Marlow for a new link.");
  expect(ownerWords("The host removed you. Ask the host for a new link.", " Marlow ")).toBe("Marlow removed you. Ask Marlow for a new link.");
  expect(ownerWords("Deploy settings are on the host’s Mac.", "Marlow")).toBe("Deploy settings are on Marlow’s Mac.");
});

it("keeps the words while no name is known", () => {
  for (const name of [null, undefined, "", "  "]) expect(ownerWords("Ask the project owner.", name)).toBe("Ask the project owner.");
});

it("puts a name in as it is written, and leaves words that only look alike", () => {
  expect(ownerWords("Ask the host.", "$& Co")).toBe("Ask $& Co.");
  expect(ownerWords("JSONL on the host Mac, in the hosted copy", "Marlow")).toBe("JSONL on the host Mac, in the hosted copy");
  expect(ownerWords("Only an Owner can steer; the ownership stays", "Marlow")).toBe("Only an Owner can steer; the ownership stays");
});
