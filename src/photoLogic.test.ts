import { expect, it } from "vitest";
import { centredSquare } from "./photoLogic";

it("takes the middle of a wide or tall picture, and all of a square one", () => {
  expect(centredSquare(4000, 3000)).toEqual({ x: 500, y: 0, side: 3000 });
  expect(centredSquare(301, 900)).toEqual({ x: 0, y: 299, side: 301 });
  expect(centredSquare(512, 512)).toEqual({ x: 0, y: 0, side: 512 });
  expect(centredSquare(1, 7)).toEqual({ x: 0, y: 3, side: 1 });
});
