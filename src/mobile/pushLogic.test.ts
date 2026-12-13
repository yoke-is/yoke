import { expect, it, vi } from "vitest";
import { registerForLink } from "./pushLogic";
import type { Link } from "./shellLogic";

it.each(["connected", "away"] as const)("registers after an authorized %s hello", async (kind) => {
  const register = vi.fn(async () => {});
  await registerForLink({ kind, mac: "My Mac" }, register);
  expect(register).toHaveBeenCalledOnce();
});
it.each(["unpaired", "signed_out", "connecting", "incompatible", "mismatch", "offline", "removed", "retired"] as const)("does not prompt or register while %s", async (kind) => {
  const register = vi.fn(async () => {});
  await registerForLink({ kind, mac: "My Mac" } as Link, register);
  expect(register).not.toHaveBeenCalled();
});
it("a failed registration leaves the connection usable and a later hello retries", async () => {
  const register = vi.fn().mockRejectedValueOnce(new Error("permission denied")).mockResolvedValueOnce(undefined);
  await registerForLink({ kind: "connected", mac: "My Mac" }, register);
  await registerForLink({ kind: "away", mac: "My Mac" }, register);
  expect(register).toHaveBeenCalledTimes(2);
});
