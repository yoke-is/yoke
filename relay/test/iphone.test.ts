import { env, SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import worker from "../src/index";

const FILE = "https://yoke.is/.well-known/apple-app-site-association";

it("names the iPhone app for sign-in and message links only, as JSON with no redirect", async () => {
  const res = await SELF.fetch(FILE, { redirect: "manual" });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/json");
  // Only `/m/`: any other yoke.is link tapped on an iPhone still opens in the browser.
  expect(await res.json()).toEqual({
    webcredentials: { apps: ["TEAMID1234.is.yoke.ios"] },
    applinks: { details: [{ appIDs: ["TEAMID1234.is.yoke.ios"], components: [{ "/": "/m/*" }] }] },
  });
  expect((await SELF.fetch(FILE, { method: "POST" })).status).toBe(405);
});

it.each(["APNS_TEAM_ID", "APNS_TOPIC"])("lets no app claim the host without %s", async (name) => {
  const res = await worker.fetch(new Request(FILE), { ...env, [name]: "" } as never, { waitUntil() {}, passThroughOnException() {} } as never);
  expect(res.status).toBe(404);
  expect(res.headers.get("cache-control")).toBe("no-store");
});

it("answers a sign-in iOS didn't hand to the app without repeating or keeping its code", async () => {
  const res = await SELF.fetch("https://yoke.is/signed-in/iphone?code=secret-code&state=secret-state");
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).toContain("log in again in the app");
  expect(html).not.toMatch(/secret-|<script|http-equiv="refresh"/i);
  expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect((await SELF.fetch("https://yoke.is/signed-in/iphone", { method: "POST" })).status).toBe(405);
  expect((await SELF.fetch("https://yoke.is/signed-in/other")).status).toBe(404);
});
