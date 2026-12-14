// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

vi.mock("../app", () => ({ refreshProject: vi.fn(), state: { status: new Map() } }));
const { unreachableBanner } = await import("./status");

const p = { id: "p", name: "Box", folder: "/w", kitchen: { host: "box", name: "chef" } } as Parameters<typeof unreachableBanner>[0];

it("shows a command in the error as code with a copy button, not as backticked prose", () => {
  const message =
    "can't reach box: Yoke couldn't confirm that the Mac answering is the one this Mac knows as box. If it is, connect once in Terminal with `ssh -o HostKeyAlias=box box.local` and accept its key, then try again.";
  const banner = unreachableBanner(p, { kind: "unreachable", message });
  expect(banner.querySelector(".code-chip code")?.textContent).toBe("ssh -o HostKeyAlias=box box.local");
  expect(banner.querySelector(".code-chip button")).not.toBeNull();
  expect(banner.textContent).not.toContain("`");
  expect(banner.textContent).toContain("connect once in Terminal with");
});
