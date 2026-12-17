import { describe, expect, it } from "vitest";
import { itemDestinations } from "../src/sharedItemPage";

const room = "0123456789abcdef0123456789abcdef";
const target = `room=${room}&kind=task&id=yoke-0cajl.13`;
const web = "https://app.yoke.is";
const mac = { label: "Open in Yoke for Mac", href: `yoke://shared-item?${target}` };
const browser = { label: "Open in browser", href: `${web}/#${target}` };

describe("itemDestinations", () => {
  it("keeps the item tab's Mac and browser links in its order", () => {
    expect(itemDestinations({ links: [browser, mac] }, web)).toEqual([browser, mac]);
    expect(itemDestinations({ links: [mac] }, web)).toEqual([mac]);
  });

  it("drops links that aren't the item page's own", () => {
    const refused = [
      { label: "Open in Yoke for Mac", href: "javascript:alert(1)" },
      { label: "Open in browser", href: `https://evil.example/#${target}` },
      { label: "Open in browser", href: `${web}.evil.example/#${target}` },
      { label: "Open in Yoke for Mac", href: browser.href },
      { label: "Open in browser", href: mac.href },
      { label: "Sign up", href: mac.href },
      { label: "Open in Yoke for Mac", href: `yoke://shared-item?room=${room}&kind=task&id=x"><script>` },
      { label: "Open in Yoke for Mac", href: `yoke://shared-item?${target}&next=https://evil.example` },
      { label: "Open in Yoke for Mac", href: `yoke://shared-item?room=nothex&kind=task&id=x` },
      { label: "Open in Yoke for Mac", href: 7 },
      null,
      "Open in Yoke for Mac",
    ];
    for (const link of refused) expect(itemDestinations({ links: [link] }, web), JSON.stringify(link)).toEqual([]);
  });

  it("offers no browser link without a web app, and each destination once", () => {
    expect(itemDestinations({ links: [browser, mac] }, "")).toEqual([mac]);
    expect(itemDestinations({ links: [mac, mac, mac] }, web)).toEqual([mac]);
  });

  it("reads nothing from an answer that isn't one", () => {
    for (const done of [null, undefined, "x", 1, {}, { links: "x" }, { links: { 0: mac } }]) {
      expect(itemDestinations(done, web)).toEqual([]);
    }
  });
});
