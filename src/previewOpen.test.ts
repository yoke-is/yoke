// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { openPreview } from "../relay/src/preview-open-client.js";

const config = { name: "ydp-preview", origin: "https://relay.example.test" };
beforeEach(() => sessionStorage.clear());
const fixture = () => ({ location: { replace: vi.fn() }, status: document.createElement("p"), storage: sessionStorage, now: () => 100_000 });

it.each(["/.//evil.example", "/a/..//evil.example"])("does not rebuild a network-path return from %s", async returnTo => {
  const options = fixture();
  const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ url: "https://preview.example.test", token: "test-preview-grant" }) });
  await openPreview({ load: vi.fn(), session: { getToken: vi.fn().mockResolvedValue("test-session-token") } }, { ...config, returnTo }, { ...options, fetch: fetcher });
  expect(new URL(options.location.replace.mock.calls[0][0]).searchParams.has("return")).toBe(false);
});

it("keeps the requested preview path through sign-in and the grant bootstrap", async () => {
  const options = fixture();
  const returning = { ...config, returnTo: "/settings/profile?tab=security" };
  await openPreview({ load: vi.fn(), session: null }, returning, options);
  expect(new URLSearchParams(new URL(options.location.replace.mock.calls[0][0]).hash.slice(1)).get("return")).toBe(returning.returnTo);
  options.location.replace.mockClear();
  const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ url: "https://preview.example.test", token: "test-preview-grant" }) });
  await openPreview({ load: vi.fn(), session: { getToken: vi.fn().mockResolvedValue("test-session-token") } }, returning, { ...options, fetch: fetcher });
  expect(new URL(options.location.replace.mock.calls[0][0]).searchParams.get("return")).toBe(returning.returnTo);
});

it("reads the sign-in return path from per-tab storage and clears it after exchange", async () => {
  const options = fixture();
  sessionStorage.setItem("yoke-preview-return:" + config.name, "/draft?view=2");
  const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ url: "https://preview.example.test", token: "test-preview-grant" }) });
  await openPreview({ load: vi.fn(), session: { getToken: vi.fn().mockResolvedValue("test-session-token") } }, config, { ...options, fetch: fetcher });
  expect(new URL(options.location.replace.mock.calls[0][0]).searchParams.get("return")).toBe("/draft?view=2");
  expect(sessionStorage.getItem("yoke-preview-return:" + config.name)).toBeNull();
});

it("redirects a signed-out viewer once, offers sign-in during a loop, and expires the guard", async () => {
  const options = fixture();
  const clerk = { load: vi.fn(), session: null };
  await openPreview(clerk, config, options);
  expect(options.location.replace).toHaveBeenCalledOnce();
  options.location.replace.mockClear();
  await openPreview(clerk, config, options);
  expect(options.location.replace).not.toHaveBeenCalled();
  expect(options.status.textContent).toContain("Sign in to continue");
  expect(options.status.querySelector("a")?.href).toBe("https://relay.example.test/preview/ydp-preview");
  await openPreview(clerk, config, { ...options, now: () => 161_000 });
  expect(options.location.replace).toHaveBeenCalledOnce();
});

it("sends the Clerk token only to the relay and puts only the scoped grant in the preview URL", async () => {
  const options = fixture();
  const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ url: "https://preview.example.test", token: "test-preview-grant" }) });
  const clerk = { load: vi.fn(), session: { getToken: vi.fn().mockResolvedValue("test-session-token") } };
  await openPreview(clerk, config, { ...options, fetch: fetcher });
  expect(fetcher).toHaveBeenCalledWith("/api/preview-grants/ydp-preview", { method: "POST", headers: { authorization: "Bearer test-session-token" } });
  expect(options.location.replace).toHaveBeenCalledWith("https://preview.example.test/__yoke/access?grant=test-preview-grant");
});

it("keeps a refused or unavailable preview on the relay and offers a retry", async () => {
  const options = fixture();
  await openPreview({ load: vi.fn(), session: { getToken: vi.fn() } }, config, { ...options, fetch: vi.fn().mockResolvedValue({ ok: false }) });
  expect(options.location.replace).not.toHaveBeenCalled();
  expect(options.status.textContent).toContain("Couldn't open this preview");
  expect(options.status.querySelector("a")).not.toBeNull();
});
