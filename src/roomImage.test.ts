import { expect, it } from "vitest";
import { fitRoomImages, ROOM_IMAGE_LIMIT, ROOM_PICTURES, roomRefusal, roomTextSize, TOO_MANY_PICTURES } from "./roomImage";

it("fits each of a message's pictures to an equal share of the room, so together they fit", async () => {
  const asked: number[] = [];
  const fit = async (picture: string, limit = ROOM_IMAGE_LIMIT) => (asked.push(limit), picture.slice(0, limit));
  const shots = Array.from({ length: 3 }, (_, i) => `data:image/png;base64,${String(i).repeat(150 * 1024)}`);
  const fitted = await fitRoomImages(shots, fit);
  expect(asked).toEqual([0, 1, 2].map(() => Math.floor(ROOM_IMAGE_LIMIT / 3)));
  expect(fitted.reduce((n, p) => n + p.length, 0)).toBeLessThanOrEqual(ROOM_IMAGE_LIMIT);
  expect(await fitRoomImages([shots[0]], fit)).toEqual([shots[0].slice(0, ROOM_IMAGE_LIMIT)]);
});

it("refuses more pictures than keep 32 KiB each, rather than shrinking them past reading", async () => {
  const fit = async (picture: string) => picture;
  expect(Math.floor(ROOM_IMAGE_LIMIT / ROOM_PICTURES)).toBeGreaterThanOrEqual(32 * 1024);
  await expect(fitRoomImages(new Array(ROOM_PICTURES).fill("x"), fit)).resolves.toHaveLength(ROOM_PICTURES);
  await expect(fitRoomImages(new Array(ROOM_PICTURES + 1).fill("x"), fit)).rejects.toThrow(TOO_MANY_PICTURES);
});

it("leaves the pictures what a message's text files don't take, counted as the message escapes them", async () => {
  expect(roomTextSize('a"\n')).toBe(7);
  expect(await fitRoomImages(["x".repeat(ROOM_IMAGE_LIMIT)], async (picture, limit) => picture.slice(0, limit), 1000)).toEqual(["x".repeat(ROOM_IMAGE_LIMIT - 1000)]);
});

it("takes a text file up to the limit the Mac reads one to, whatever it escapes to, and keeps 32 KB for each picture", () => {
  const md = (text: string) => ({ name: "plan.md", text });
  const full = ("- a line of the plan\n").repeat(5000).slice(0, 96 * 1024);
  expect(roomTextSize(full)).toBeGreaterThan(96 * 1024);
  expect(roomRefusal([], 0, md(full))).toBe("");
  // Two pictures still have their share beside it, a third wouldn't.
  const shot = { name: "shot.png" };
  expect(roomRefusal(["x".repeat(90 * 1024)], 1, shot)).toBe("");
  expect(roomRefusal(["x".repeat(90 * 1024)], 2, shot)).toBe("shot.png doesn't fit beside what's attached. Send it in another message.");
  expect(roomRefusal([], 5, md("hi"))).toBe("plan.md doesn't fit beside what's attached. Send it in another message.");
  expect(roomRefusal([], 4, shot)).toBe("");
  expect(roomRefusal([], 5, shot)).toBe(TOO_MANY_PICTURES);
  // One that can't go even alone isn't sent to another message.
  for (const text of [`${full}x`, '"'.repeat(90 * 1024)]) expect(roomRefusal([], 0, md(text))).toBe("plan.md is too big: a message can carry about 96 KB of text files.");
});
