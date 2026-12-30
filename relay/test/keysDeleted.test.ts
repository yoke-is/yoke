// A project deleted while a request for its keys is under way: it answers as a deleted room does.
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { call, mockClerk, project } from "./projectFixture";

beforeEach(mockClerk);
afterEach(() => { vi.restoreAllMocks(); });

type Room = { erase(): Promise<void>; ownerDeleted(): Promise<boolean> };

it.each([
  ["GET", "/keys"], ["PUT", "/keys"], ["GET", "/chain"], ["PUT", "/chain"], ["DELETE", "/chain"], ["GET", "/epochs"], ["PUT", "/epochs/1"],
])("%s %s answers no_room when the project is deleted while its creator's account is checked again", async (method, path) => {
  const p = await project();
  const ada = await p.member("ada");
  let asked = 0;
  await runInDurableObject(p.stub, (it) => {
    const room = it as unknown as Room;
    const real = room.ownerDeleted.bind(room);
    // It asks another object, so the deletion can land before that answers. The first time is before
    // the caller is known; the second is the last wait before the keys are read.
    room.ownerDeleted = async () => {
      const answer = await real();
      if (++asked === 2) await room.erase();
      return answer;
    };
  });
  const body = method === "GET" ? undefined : {};
  expect(await call(ada, method, `/api/rooms/${p.room}${path}`, body)).toEqual({ status: 404, body: { error: "no_room" } });
  expect(asked).toBe(2);
  const left = await runInDurableObject(p.stub, (_, ctx) => ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name IN ('members', 'room_keys')").toArray());
  expect(left).toEqual([]);
});
