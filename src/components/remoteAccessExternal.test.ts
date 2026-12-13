// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({ setMode: vi.fn(), call: vi.fn(async (..._args: unknown[]) => null) }));
vi.mock("../app", () => app);
import { remoteAccessHelp } from "./remoteAccessHelp";
it("opens the reference through Yoke and reports failure without a raw error", async () => {
  const guide = remoteAccessHelp({ id: "external-help", name: "iMac", folder: "/p", kitchen: { host: "imac", name: "p" } }, "identity");
  document.body.append(guide); guide.open = true;
  const reference = [...guide.querySelectorAll<HTMLElement>('a,button')].find(n => n.textContent === 'OpenSSH key and fingerprint reference')!;
  reference.click();
  await vi.waitFor(() => expect(app.call).toHaveBeenCalledWith('open_url', { url: 'https://man.openbsd.org/ssh-keygen' }));
  app.call.mockRejectedValueOnce(new Error('private launcher path'));
  reference.click(); await vi.waitFor(() => expect(guide.textContent).toContain("Couldn't open the reference"));
  expect(guide.textContent).not.toContain('private launcher'); guide.remove();
});
