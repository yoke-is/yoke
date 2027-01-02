// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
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
  expect(options.status.textContent).toContain("Sign up or log in to continue");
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

describe("a link for one person", () => {
  const secret = "5".repeat(64), key = "yoke-preview-link:" + config.name;
  const yes = { ok: true, status: 200, json: async () => ({ url: "https://preview.example.test", token: "test-preview-grant" }) };
  const no = { ok: false, status: 403 };
  const signedIn = () => ({ load: vi.fn(), session: { getToken: vi.fn().mockResolvedValue("test-session-token") } });
  /** The page with a link in this tab's storage, and the relay's answers in order. */
  const arrive = (...answers: (object | Error)[]) => {
    const options = fixture();
    document.body.replaceChildren(options.status);
    sessionStorage.setItem(key, secret);
    const fetcher = vi.fn();
    for (const answer of answers) if (answer instanceof Error) fetcher.mockRejectedValueOnce(answer); else fetcher.mockResolvedValueOnce(answer);
    return { ...options, fetch: fetcher };
  };
  const button = () => document.querySelector("button");
  const asked = (page: { fetch: ReturnType<typeof vi.fn> }) => JSON.stringify(page.fetch.mock.calls);

  it("is sent only by Open, in the body, to someone signed in on the way here", async () => {
    const page = arrive(no, yes);
    await openPreview({ load: vi.fn(), session: null }, { ...config, returnTo: "/draft" }, page);
    expect(page.location.replace.mock.calls[0][0]).toBe("https://relay.example.test/preview/ydp-preview#return=%2Fdraft");
    expect(page.fetch).not.toHaveBeenCalled();
    page.location.replace.mockClear();

    await openPreview(signedIn(), { ...config, returnTo: "/draft" }, page);
    expect(page.fetch).toHaveBeenCalledOnce();
    expect(asked(page)).not.toContain(secret);
    expect(page.status.textContent).toBe("Your Yoke account stays on this product's list until its owner removes it. They'll see that this link was used and, if it was made for several people, the name on your Yoke account.");
    expect(document.activeElement).not.toBe(button());
    expect(sessionStorage.getItem(key)).toBe(secret);

    button()!.click();
    await vi.waitFor(() => expect(page.location.replace).toHaveBeenCalledWith("https://preview.example.test/__yoke/access?grant=test-preview-grant&return=%2Fdraft"));
    expect(page.fetch.mock.calls[1]).toEqual(["/api/preview-grants/ydp-preview", { method: "POST", headers: { authorization: "Bearer test-session-token" }, body: JSON.stringify({ link: secret }) }]);
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it("isn't asked about or sent for someone who can already open the product", async () => {
    const page = arrive(yes);
    await openPreview(signedIn(), config, page);
    expect(page.location.replace).toHaveBeenCalledOnce();
    expect(page.fetch).toHaveBeenCalledOnce();
    expect(asked(page)).not.toContain(secret);
    expect(button()).toBeNull();
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it("is forgotten once it's refused, and the page says what to do", async () => {
    const page = arrive(no, no);
    await openPreview(signedIn(), config, page);
    button()!.click();
    await vi.waitFor(() => expect(page.status.textContent).toBe("This link no longer works. Ask for a new one."));
    expect(button()).toBeNull();
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(page.location.replace).not.toHaveBeenCalled();
  });

  it("is kept while the relay can't answer, and Open tries again with it", async () => {
    const page = arrive(no, new TypeError("offline"), { ok: false, status: 503 }, { ok: false, status: 429 }, yes);
    await openPreview(signedIn(), config, page);
    for (let tries = 2; tries <= 4; tries++) {
      button()!.click();
      expect(button()!.disabled).toBe(true);
      await vi.waitFor(() => expect(button()!.disabled).toBe(false));
      expect(page.fetch).toHaveBeenCalledTimes(tries);
      expect(page.status.textContent).toBe("Couldn't open it just now. Try again.");
      expect(sessionStorage.getItem(key)).toBe(secret);
    }
    button()!.click();
    await vi.waitFor(() => expect(page.location.replace).toHaveBeenCalledOnce());
    expect(page.fetch.mock.calls[4][1].body).toBe(JSON.stringify({ link: secret }));
  });

  it.each([["the product is paused", 402], ["the product is down", 404], ["the relay can't answer", 503]])("isn't offered or lost when %s", async (_, status) => {
    const page = arrive({ ok: false, status });
    await openPreview(signedIn(), config, page);
    expect(button()).toBeNull();
    expect(page.status.textContent).toContain("Couldn't open this preview");
    expect(sessionStorage.getItem(key)).toBe(secret);
  });

  it("is the one this tab holds when Open is pressed", async () => {
    const page = arrive(no, yes);
    await openPreview(signedIn(), config, page);
    sessionStorage.setItem(key, "a newer link");
    button()!.click();
    await vi.waitFor(() => expect(page.location.replace).toHaveBeenCalledOnce());
    expect(page.fetch.mock.calls[1][1].body).toBe(JSON.stringify({ link: "a newer link" }));
  });

  it("is offered only for its own product", async () => {
    const page = arrive(no);
    await openPreview(signedIn(), { ...config, name: "ydp-other" }, page);
    expect(button()).toBeNull();
    expect(page.status.textContent).toContain("Couldn't open this preview");
  });
});

it("sends the mark of the browser that asked with the grant request, once", async () => {
  const options = fixture(), state = "a".repeat(64), key = "yoke-preview-state:" + config.name;
  sessionStorage.setItem(key, state);
  const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ url: "https://preview.example.test", token: "test-preview-grant" }) });
  await openPreview({ load: vi.fn(), session: { getToken: vi.fn().mockResolvedValue("test-session-token") } }, config, { ...options, fetch: fetcher });
  expect(fetcher.mock.calls[0][1].body).toBe(JSON.stringify({ state }));
  expect(sessionStorage.getItem(key)).toBeNull();
});
