// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { remoteProblem } from "./remoteStatus";
const p = { id: "p", name: "Pool House iMac", remote_agent: true, folder: "/p", kitchen: { host: "imac", name: "pool" } };
it.each([
  "Permission denied (os error 13)",
  "couldn't execute ssh: Permission denied (os error 13)",
  "Operation not permitted (os error 1)",
  'Load key "/Users/me/.ssh/key": Permission denied\nuser@imac: Permission denied (publickey)',
  "sign_and_send_pubkey: signing failed for ED25519 from agent: agent refused operation\nPermission denied (publickey)",
  "no such identity: /Users/me/.ssh/key: No such file or directory",
  "no such identity: /Users/me/.ssh/key: No such file or directory\nPermission denied (publickey)",
])("keeps local access failure %s on the sending Mac", (message) => {
  const problem = remoteProblem(p, { kind: "unreachable", message });
  expect(problem?.action).toContain("this Mac");
  expect(problem?.action).not.toContain("Remote Login");
  expect(problem?.help).toBe("local");
});
it.each(["Permission denied (publickey,password)", "Permission denied (keyboard-interactive)"])("keeps actual destination login rejection %s distinct", message => {
  expect(remoteProblem(p, { kind: "unreachable", message })).toMatchObject({ label: "Connection needs attention", help: "login" });
});
it.each(["Permission denied", "Permission denied (os error 42)", "No such file or directory (os error 2)"])("uses cause-neutral help for %s", message => {
  const problem = remoteProblem(p, { kind: "unreachable", message });
  expect(problem?.action).not.toContain("Remote Login"); expect(problem?.help).toBe("access");
});
it.each(["Host key verification failed", "REMOTE HOST IDENTIFICATION HAS CHANGED!", "WARNING: POSSIBLE DNS SPOOFING DETECTED!", "No ED25519 host key is known for imac and you have requested strict checking.", "imac: Yoke couldn't confirm that the Mac answering is the one this Mac knows as imac."])("offers identity verification for %s", message => {
  expect(remoteProblem(p, { kind: "unreachable", message })).toMatchObject({ label: "Mac identity unverified", help: "identity" });
});
