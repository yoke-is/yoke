import { expect, it } from "vitest";
import { fitRoomImages, ROOM_IMAGE_LIMIT } from "./roomImage";

it("fits each of a message's pictures to an equal share of the room, so together they fit", async () => {
  const asked: number[] = [];
  const fit = async (picture: string, limit = ROOM_IMAGE_LIMIT) => (asked.push(limit), picture.slice(0, limit));
  const shots = Array.from({ length: 3 }, (_, i) => `data:image/png;base64,${String(i).repeat(150 * 1024)}`);
  const fitted = await fitRoomImages(shots, fit);
  expect(asked).toEqual([0, 1, 2].map(() => Math.floor(ROOM_IMAGE_LIMIT / 3)));
  expect(fitted.reduce((n, p) => n + p.length, 0)).toBeLessThanOrEqual(ROOM_IMAGE_LIMIT);
  expect(await fitRoomImages([shots[0]], fit)).toEqual([shots[0].slice(0, ROOM_IMAGE_LIMIT)]);
});
