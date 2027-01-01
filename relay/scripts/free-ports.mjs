import { createServer } from "node:net";

/** `count` different free ports on 127.0.0.1: each stays open until all are picked, since the system can give a
 *  port that was let go again. They are free when this answers; another program can still take one before it is used. */
export async function freePorts(count) {
  const probes = Array.from({ length: count }, () => createServer());
  await Promise.all(probes.map((p) => new Promise((r) => p.listen(0, "127.0.0.1", r))));
  const ports = probes.map((p) => p.address().port);
  await Promise.all(probes.map((p) => new Promise((r) => p.close(r))));
  return ports;
}
