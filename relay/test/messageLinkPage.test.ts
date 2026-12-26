import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const project = "01M9HVYV5NYG2WAZ2W2D2HCSFV";
const message = "01MAB89KXCXZPW1PS1HE3E6YJK";
const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const open = (path: string, userAgent = mac) =>
  worker.fetch(new Request(`https://yoke.is${path}`, { headers: { "user-agent": userAgent } }), env);
/** The page with the ids it was asked for taken out, and the per-response nonce. */
const shape = (html: string, ids: string[]) =>
  ids.reduce((s, id) => s.split(id).join("ID"), html).replace(/nonce="[^"]+"/g, 'nonce="N"');

describe("a message link's page", () => {
  it("hands Yoke on the Mac the two ids, and nothing else", async () => {
    const page = await open(`/m/${project}/${message}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(`<a href="yoke://message?project=${project}&amp;id=${message}">Open in Yoke</a>`);
    expect(html).toContain("<h1>A message in Yoke</h1>");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(page.headers.get("content-security-policy")).toMatch(/^default-src 'none'; style-src 'nonce-[^']+'; frame-ancestors 'none'/);
  });

  it("looks the same for a project or message nobody has, and to someone not in the project", async () => {
    // Nothing is stored for any id, so an unknown pair is a stranger's view of a real one.
    const real = await (await open(`/m/${project}/${message}`)).text();
    const unknown = "7ZZZZZZZZZZZZZZZZZZZZZZZZZ";
    const other = await (await open(`/m/${unknown}/${unknown}`)).text();
    expect(shape(other, [unknown])).toBe(shape(real, [project, message]));
    const signedIn = await (await worker.fetch(new Request(`https://yoke.is/m/${project}/${message}`, {
      headers: { "user-agent": mac, authorization: "Bearer someone", cookie: "__session=someone" },
    }), env)).text();
    expect(shape(signedIn, [project, message])).toBe(shape(real, [project, message]));
  });

  it("says where the message opens on a phone that loads the page, with no link into the app", async () => {
    const html = await (await open(`/m/${project}/${message}`, iphone)).text();
    expect(html).toContain("opens in Yoke on your Mac, or in Yoke for iPhone paired with it.");
    const android = await (await open(`/m/${project}/${message}`, "Mozilla/5.0 (Linux; Android 16; Pixel 10)")).text();
    expect(android).toContain("opens in Yoke on your Mac. This");
    expect(html).not.toContain("yoke://");
  });

  it.each([
    `/m/${project.toLowerCase()}/${message}`,
    `/m/${project}/${message}x`,
    `/m/${project}/msg-${message}`,
    `/m/${project}/8${message.slice(1)}`,
    `/m/${project}/${message.slice(0, 25)}I`,
    `/m/${project}`,
    `/m/${project}/${message}/more`,
    `/m/${project}/%3Cscript%3E`,
    "/m/",
    `/m//${message}`,
  ])("answers a malformed link %s with a bare 404", async (path) => {
    const page = await open(path);
    expect(page.status).toBe(404);
    expect(await page.text()).toBe("");
  });
});
