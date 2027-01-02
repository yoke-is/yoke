import { expect, it } from "vitest";
import { fitRoomImages, ROOM_IMAGE_LIMIT, ROOM_PICTURES, TOO_MANY_PICTURES } from "./roomImage";

it("fits each of a message's pictures to an equal share of the room, so together they fit", async () => {
  const asked: number[] = [];
  const fit = async (picture: string, limit = ROOM_IMAGE_LIMIT) => (asked.push(limit), picture.slice(0, limit));
  const shots = Array.from({ length: 3 }, (_, i) => `data:image/png;base64,${String(i).repeat(150 * 1024)}`);
  const fitted = await fitRoomImages(shots, fit);
  expect(asked).toEqual([54_613, 54_613, 54_614]);
  expect(fitted.reduce((n, p) => n + p.length, 0)).toBeLessThanOrEqual(ROOM_IMAGE_LIMIT);
  expect(await fitRoomImages([shots[0]], fit)).toEqual([shots[0].slice(0, ROOM_IMAGE_LIMIT)]);
});

it("gives a detailed picture the room a simple one leaves, and keeps their order", async () => {
  const fit = async (picture: string, limit = ROOM_IMAGE_LIMIT) => picture.slice(0, limit);
  const sizes = async (...kib: number[]) => (await fitRoomImages(kib.map((n) => "x".repeat(n * 1024)), fit)).map((p) => p.length / 1024);
  expect(await sizes(150, 10, 40)).toEqual([110, 10, 40]);
  // Two that need more than an equal share split what the third leaves.
  expect(await sizes(150, 10, 150)).toEqual([75, 10, 75]);
});

it("refuses more pictures than keep 32 KiB each, rather than shrinking them past reading", async () => {
  const fit = async (picture: string) => picture;
  expect(Math.floor(ROOM_IMAGE_LIMIT / ROOM_PICTURES)).toBeGreaterThanOrEqual(32 * 1024);
  await expect(fitRoomImages(new Array(ROOM_PICTURES).fill("x"), fit)).resolves.toHaveLength(ROOM_PICTURES);
  await expect(fitRoomImages(new Array(ROOM_PICTURES + 1).fill("x"), fit)).rejects.toThrow(TOO_MANY_PICTURES);
});
