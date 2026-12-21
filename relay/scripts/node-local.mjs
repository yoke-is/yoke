// The Mac's real node against this relay on plain workerd, so both sides must sign the same text. It starts
// the server workerd-local.mjs does, then runs the one Rust test that pairs a node with it, follows a project,
// has its agents take, finish and be stopped on tasks, and goes through Stop and Resume
// (`the_node_works_with_the_real_relay` in src-tauri/src/yoked/tests.rs).
//
//   node scripts/node-local.mjs
//
// Needs a Mac with Rust. The node's key and the person's confirm are stand-ins: no Keychain, no Touch ID.
// Nothing leaves this machine.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dir, endAfter, localServer, run } from "./workerd-local.mjs";

const TEST = "yoked::tests::the_node_works_with_the_real_relay";

await endAfter(async () => {
  const { base, host, start, call } = await localServer();
  await start();
  const { room } = await call(host, "POST", "/api/rooms", { org: host.org, guest_scope: "project" });
  // Its tasks are on the server once a Mac has moved them there.
  const write = (path, body) => call(host, "POST", `/api/projects/${room}${path}`, { id: randomUUID(), ...body });
  await write("/import/finish", await write("/import", { tasks: [{ id: "old-1", title: "Brought over" }], first: true }));
  const cargo = run("../scripts/cargo-slot.sh", ["test", "--features", "dev-tools,update-e2e", "--lib", "--", "--ignored", "--exact", TEST],
    // A test stopped midway leaves its temp folder, so that goes in the one deleted here.
    { YOKE_NODE_RELAY: base, YOKE_NODE_TOKEN: host.token, YOKE_NODE_ROOM: room, TMPDIR: dir },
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
  console.log("PASS node: the real node paired with the real relay, its agents took, finished and were stopped on tasks, and Stop and Resume closed and reopened its connection without losing a message.");
});
