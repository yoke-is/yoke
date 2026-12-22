import { expect, it } from "vitest";
import calls from "../test-fixtures/calls.json";
import { ENDED_WHY, REFUSED, readCallAsk, readCallFrame, readCallKey, readCallPass, readCallRefusal } from "./callFormats";

type Read = (v: unknown) => unknown;
const each: [string, Read, unknown][] = [
  ["a call that is on", readCallFrame, calls.on],
  ["a call being replaced", readCallFrame, calls.changing],
  ["no call", readCallFrame, calls.off],
  ["a call that ended", readCallFrame, calls.ended],
  ...calls.asks.map((ask): [string, Read, unknown] => [`ask ${ask.op}`, readCallAsk, ask]),
  ["a pass with the key", readCallPass, calls.pass],
  ["a pass whose key a keeper sends", readCallPass, calls.pass_from_keeper],
  ...calls.refusals.map(({ body }): [string, Read, unknown] => [`refusal ${body.error}`, readCallRefusal, body]),
  ["the key", readCallKey, calls.key],
];

/** Every copy of `v` with one field, at any depth, called something else. */
function renamed(v: unknown): unknown[] {
  if (Array.isArray(v)) return v.flatMap((x, i) => renamed(x).map((y) => v.map((z, j) => (j === i ? y : z))));
  if (typeof v !== "object" || v === null) return [];
  return Object.entries(v).flatMap(([k, x]) => {
    const { [k]: _, ...rest } = v as Record<string, unknown>;
    return [{ ...rest, [`${k}_`]: x }, ...renamed(x).map((y) => ({ ...v, [k]: y }))];
  });
}

it.each(each)("reads %s whole, and not with a field renamed", (_, read, v) => {
  expect(read(v)).toEqual(v);
  const wrong = renamed(v);
  expect(wrong.length).toBeGreaterThan(0);
  for (const w of wrong) expect(read(w), JSON.stringify(w)).not.toEqual(v);
});

it("drops a field it doesn't know, so a later version can add one", () => {
  expect(readCallFrame({ ...calls.on, later: 1, call: { ...calls.on.call, later: 1 } })).toEqual(calls.on);
  expect(readCallPass({ ...calls.pass, later: 1 })).toEqual(calls.pass);
});

it("knows each way a call ends and each refusal's status", () => {
  expect(ENDED_WHY).toEqual(calls.ended_why);
  expect(Object.entries(REFUSED)).toEqual(calls.refusals.map(({ status, body }) => [body.error, status]));
});

it.each([
  ["short", "AQID"], ["padded", `${calls.key.bytes}=`], ["not base64url", calls.key.bytes.replace("A", "+")],
  ["with bits past its 32 bytes", `${calls.key.bytes.slice(0, -1)}B`],
])("refuses a key that is %s", (_, bytes) => {
  expect(readCallKey({ ...calls.key, bytes })).toBeUndefined();
  expect(readCallPass({ ...calls.pass, key: { from: "relay", bytes } })).toBeUndefined();
});
