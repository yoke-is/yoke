import { expect, it, vi } from "vitest";
import { createPushRegistration } from "./pushLogic";
import type { Link } from "./shellLogic";
const connected: Link = { kind: "connected", mac: "My Mac" };
it.each(["connected", "away"] as const)("registers after an authorized %s hello", async (kind) => {
  const register = vi.fn(async () => {});
  await createPushRegistration(register).update({ kind, mac: "My Mac" });
  expect(register).toHaveBeenCalledOnce();
});
it.each(["unpaired", "signed_out", "connecting", "incompatible", "mismatch", "offline", "removed", "retired", "deleted"] as const)("does not prompt or register while %s", async (kind) => {
  const register = vi.fn(async () => {});
  await createPushRegistration(register).update({ kind, mac: "My Mac" } as Link);
  expect(register).not.toHaveBeenCalled();
});
it("reconnects and an away/connected transition do not repeat a successful registration", async () => {
  const register = vi.fn(async () => {}), notifications = createPushRegistration(register);
  for (const kind of ["connected", "offline", "connecting", "away", "connected"] as const) await notifications.update({ kind, mac: "My Mac" });
  expect(register).toHaveBeenCalledOnce();
});
it("denial is remembered until an explicit foreground, pairing or account reset", async () => {
  const register = vi.fn().mockRejectedValueOnce("denied").mockResolvedValue(undefined);
  const notifications = createPushRegistration(register);
  await notifications.update(connected);await notifications.update(connected);
  expect(register).toHaveBeenCalledOnce();
  notifications.reset();await notifications.update(connected);
  expect(register).toHaveBeenCalledTimes(2);
});
it("a new pairing waits for the previous request before trying instead of hitting native busy", async () => {
  let settle!: () => void;
  const register = vi.fn().mockImplementationOnce(() => new Promise<void>(r => { settle = r; })).mockResolvedValue(undefined);
  const notifications = createPushRegistration(register);
  const first = notifications.update(connected);
  await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
  await notifications.update(connected);notifications.reset();await notifications.update(connected);
  expect(register).toHaveBeenCalledOnce();
  settle();await first;
  await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
});
it("unpair cancels a queued retry until another paired hello", async () => {
  let settle!: () => void;
  const register = vi.fn().mockImplementationOnce(() => new Promise<void>(r => { settle = r; })).mockResolvedValue(undefined);
  const notifications = createPushRegistration(register);
  const first = notifications.update(connected);
  await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
  await notifications.update({ kind: "unpaired" });settle();await first;
  expect(register).toHaveBeenCalledOnce();
  await notifications.update(connected);expect(register).toHaveBeenCalledTimes(2);
});

it("a transient failure retries on a later hello after backoff", async () => {
  let time = 0;
  const register = vi.fn().mockRejectedValueOnce("retryable").mockResolvedValue(undefined);
  const notifications = createPushRegistration(register, () => time);
  await notifications.update(connected);await notifications.update(connected);
  expect(register).toHaveBeenCalledOnce();
  time = 10_000;await notifications.update(connected);
  expect(register).toHaveBeenCalledTimes(2);
  await notifications.update(connected);expect(register).toHaveBeenCalledTimes(2);
});
it("transient failures stop after three attempts until a new explicit context", async () => {
  let time = 0;
  const register = vi.fn().mockRejectedValue("retryable");
  const notifications = createPushRegistration(register, () => time);
  for (let n = 0; n < 6; n++) { time = n * 10_000;await notifications.update(connected); }
  expect(register).toHaveBeenCalledTimes(3);
  notifications.reset();await notifications.update(connected);
  expect(register).toHaveBeenCalledTimes(4);
});
