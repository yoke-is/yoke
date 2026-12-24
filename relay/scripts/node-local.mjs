// The Mac's real node against this relay on plain workerd, so both sides must sign the same text. It starts
// the server workerd-local.mjs does, then runs the one Rust test that pairs a node with it, follows a project,
// has its agents take, finish and be stopped on tasks, goes through Stop and Resume, and sends an agent's output
// (`the_node_works_with_the_real_relay` in src-tauri/src/yoked/tests.rs). The node reaches the relay through
// `losingOneAck`, which loses one acknowledgement and keeps what went each way, so this can check where each part of
// the output began.
//
//   node scripts/node-local.mjs
//
// Needs a Mac with Rust. The node's key and the person's confirm are stand-ins: no Keychain, no Touch ID.
// Nothing leaves this machine.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { connect, createServer } from "node:net";
import { dir, endAfter, localServer, run } from "./workerd-local.mjs";

const TEST = "yoked::tests::the_node_works_with_the_real_relay";

/** Takes the whole frames off the front of `state.rest`, each `{op, body, raw}`, unmasked. */
function* frames(state) {
  for (;;) {
    const b = state.rest;
    if (b.length < 2) return;
    let [at, length] = [2, b[1] & 127];
    if (length > 125) {
      const size = length === 126 ? 2 : 8;
      if (b.length < 2 + size) return;
      length = size === 2 ? b.readUInt16BE(2) : Number(b.readBigUInt64BE(2));
      at += size;
    }
    const mask = b[1] & 128 ? b.subarray(at, (at += 4)) : undefined;
    if (b.length < at + length) return;
    const body = Buffer.from(b.subarray(at, at + length));
    if (mask) for (let i = 0; i < length; i++) body[i] ^= mask[i % 4];
    state.rest = b.subarray(at + length);
    yield { op: b[0] & 15, body, raw: b.subarray(0, at + length) };
  }
}

/** Passes connections on to the relay at `to`, unchanged, but for the first acknowledgement of a part that doesn't
 *  begin its agent's output: that one is dropped and the connection closed, as when a network fails at that
 *  moment. `parts` holds each part of output the node sent and the `ack` the relay answered it with. */
async function losingOneAck(to) {
  const parts = [];
  let lost = false;
  const server = createServer((node) => {
    const relay = connect(Number(new URL(to).port), "127.0.0.1");
    const end = () => (node.destroy(), relay.destroy());
    for (const s of [node, relay]) s.on("error", end).on("close", end);
    let data, waiting;
    // Each side's bytes still to be read as frames, once its HTTP head has passed.
    const [up, down] = [{ rest: Buffer.alloc(0) }, { rest: Buffer.alloc(0) }];
    const pass = (state, out, bytes, onFrame) => {
      state.rest = Buffer.concat([state.rest, bytes]);
      if (!state.open) {
        const head = state.rest.indexOf("\r\n\r\n");
        if (head < 0) return;
        out.write(state.rest.subarray(0, head + 4));
        state.rest = state.rest.subarray(head + 4);
        state.open = true;
      }
      for (const f of frames(state)) {
        if (onFrame(f) === false) return end();
        out.write(f.raw);
      }
    };
    node.on("data", (bytes) => {
      data ??= bytes.toString("latin1").startsWith("GET /api/nodes/data?");
      if (!data) return relay.write(bytes);
      pass(up, relay, bytes, ({ op, body }) => {
        if (op !== 2) return;
        const line = body.indexOf("\n");
        const { agent, project, offset, bytes: said } = JSON.parse(body.subarray(0, line));
        parts.push((waiting = { agent, project, offset, said, text: body.subarray(line + 1).toString(), frame: body.length }));
      });
    });
    relay.on("data", (bytes) => {
      if (!data) return node.write(bytes);
      pass(down, node, bytes, ({ op, body }) => {
        const m = op === 1 ? JSON.parse(body) : undefined;
        if (m?.type !== "ack") return;
        waiting.ack = m.bytes;
        if (lost || waiting.offset === 0) return;
        waiting.lost = lost = true;
        return false;
      });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, parts };
}

await endAfter(async () => {
  const { base, host, guest, start, call } = await localServer();
  await start();
  const { room } = await call(host, "POST", "/api/rooms", { org: host.org, guest_scope: "project" });
  // Its tasks are on the server once a Mac has moved them there.
  const write = (path, body) => call(host, "POST", `/api/projects/${room}${path}`, { id: randomUUID(), ...body });
  await write("/import/finish", await write("/import", { tasks: [{ id: "old-1", title: "Brought over" }], first: true }));
  const { room: other } = await call(guest, "POST", "/api/rooms", { org: guest.org, guest_scope: "project" });
  const output = `agent-output-${randomUUID()}`;
  const { base: lossy, parts } = await losingOneAck(base);
  const cargo = run("../scripts/cargo-slot.sh", ["test", "--features", "dev-tools,update-e2e", "--lib", "--", "--ignored", "--exact", TEST],
    // A test stopped midway leaves its temp folder, so that goes in the one deleted here.
    { YOKE_NODE_RELAY: lossy, YOKE_NODE_TOKEN: host.token, YOKE_NODE_ROOM: room, YOKE_NODE_OTHER_ROOM: other, YOKE_NODE_OUTPUT: output, TMPDIR: dir },
    { cwd: "../src-tauri", stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  cargo.stdout.on("data", (c) => {
    out += c;
    process.stdout.write(c);
  });
  const code = await new Promise((r, no) => cargo.once("error", no).once("close", r));
  assert.equal(code, 0, "the node's test failed");
  // cargo also succeeds when the name matches no test.
  assert.match(out, /test result: ok\. 1 passed/, `${TEST} didn't run`);

  const sent = parts.map((p) => [p.agent, p.project, p.offset, p.text, !!p.lost]);
  assert.deepEqual(sent, [
    ["a1", room, 0, "one\n", false],
    ["a1", room, 4, "two\n", true],
    ["a1", room, 4, "two\n", false],
    ["b", room, 0, output, false],
  ], "each part begins where the last acknowledged one ended, and none goes for another team's project");
  for (const p of parts) assert.deepEqual([p.said, p.ack], [p.text.length, p.frame], "the relay acknowledges the whole part");
  console.log("PASS node: the real node paired with the real relay, its agents took, finished and were stopped on tasks, and Stop and Resume closed and reopened its connection without losing a message. The relay acknowledged an agent's output, the node sent the part whose acknowledgement was lost again from the same place, and it sent none for another team's project, which the relay refused.");
});
