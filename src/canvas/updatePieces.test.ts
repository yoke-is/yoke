import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { pieces } from "./updatePieces";

/** A seeded random number source, so a failure repeats. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
}

/** Three peers editing one canvas's maps: sets, overwrites and deletes, big values among them. */
function history(seed: number) {
  const r = rng(seed);
  // Client ids are random unless set: three per seed, so a failure repeats.
  const peers = [1, 2, 3].map((n) => {
    const d = new Y.Doc();
    d.clientID = seed * 10 + n;
    return d;
  });
  for (let step = 0; step < 120; step++) {
    const d = peers[Math.floor(r() * peers.length)];
    const m = d.getMap(r() < 0.7 ? "elements" : "files");
    const key = `k${Math.floor(r() * 25)}`;
    if (r() < 0.2 && m.has(key)) m.delete(key);
    else m.set(key, { id: key, version: step, data: "x".repeat(r() < 0.1 ? 3000 : Math.floor(r() * 200)) });
    // Now and then two peers catch up with each other.
    if (r() < 0.3) {
      const other = peers[Math.floor(r() * peers.length)];
      Y.applyUpdate(other, Y.encodeStateAsUpdate(d, Y.encodeStateVector(other)));
    }
  }
  const doc = new Y.Doc();
  for (const p of peers) Y.applyUpdate(doc, Y.encodeStateAsUpdate(p));
  return { doc, peers };
}

describe("a Yjs update in pieces", () => {
  it("gives a peer exactly what the whole update would, each piece under the cap, and a lost piece comes with the next sync", () => {
    let most = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const { doc, peers } = history(seed);
      // A late joiner who has nothing, and one who has one peer's part.
      for (const start of [new Y.Doc(), (() => { const d = new Y.Doc(); Y.applyUpdate(d, Y.encodeStateAsUpdate(peers[0])); return d; })()]) {
        const whole = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(start));
        const max = 4000;
        const got = pieces(whole, max)!;
        expect(got, `seed ${seed}`).not.toBeNull();
        expect(got.length > 1).toBe(whole.length > max);
        most = Math.max(most, got.length);
        for (const p of got) expect(p.length).toBeLessThanOrEqual(max);
        // Nothing is sent twice: the pieces add up to about the whole.
        expect(got.reduce((n, p) => n + p.length, 0)).toBeLessThan(whole.length * 1.1 + 100);
        // In order: what the whole update gives.
        const peer = new Y.Doc();
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(start));
        for (const p of got) Y.applyUpdate(peer, p);
        expect(peer.toJSON(), `seed ${seed}`).toEqual(doc.toJSON());
        expect(Y.decodeStateVector(Y.encodeStateVector(peer)), `seed ${seed}`).toEqual(Y.decodeStateVector(Y.encodeStateVector(doc)));
        // One piece lost: Yjs holds back what builds on it, and the next sync fills it in.
        if (got.length > 2) {
          const gap = new Y.Doc();
          Y.applyUpdate(gap, Y.encodeStateAsUpdate(start));
          got.forEach((p, i) => i !== 1 && Y.applyUpdate(gap, p));
          Y.applyUpdate(gap, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(gap)));
          expect(gap.toJSON(), `seed ${seed}`).toEqual(doc.toJSON());
          expect(gap.store.pendingStructs).toBeNull();
        }
      }
    }
    expect(most).toBeGreaterThan(3);
  });

  it("leaves an update that fits as it is, and gives up on an item bigger than the cap", () => {
    const d = new Y.Doc();
    d.getMap("elements").set("a", { id: "a" });
    const small = Y.encodeStateAsUpdate(d);
    expect(pieces(small, 1000)).toEqual([small]);
    d.getMap("files").set("img", { id: "img", dataURL: "x".repeat(5000) });
    expect(pieces(Y.encodeStateAsUpdate(d), 2000)).toBeNull();
  });
});
