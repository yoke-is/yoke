import { describe, expect, it } from "vitest";
import { shortAddress } from "./linkLabelLogic";

const shown = (address: string) => {
  const short = shortAddress(address);
  if (short) expect(short.head + short.shown + short.tail, "nothing of it is lost").toBe(address);
  return short && short.shown;
};

describe("a long address in short", () => {
  it("shows the site and the parts of the path that fit", () => {
    expect(shown("https://github.com/yoke-is/yoke/blob/main/src/components/chatView.ts?plain=1#L200")).toBe("github.com/yoke-is/yoke/blob/main/src/");
    expect(shown("docs.example.com/guides/getting-started/installing-on-a-mac")).toBe("docs.example.com/guides/getting-started/");
    expect(shown("https://github.com/yoke-is/yoke/pull/3486#discussion_r123456")).toBe("github.com/yoke-is/yoke/pull/3486#");
    expect(shown("HTTP://example.com/search?q=a-long-question-about-something-else")).toBe("example.com/search?");
  });

  it("shows some of a first part too long to fit", () => {
    expect(shown("https://example.com/how-we-moved-every-message-to-the-new-server")).toBe("example.com/how-we-moved-every-message-t");
    expect(shown(`https://example.com/${"a".repeat(27)}😀 and`.replace(" and", "bcdef"))).toBe(`example.com/${"a".repeat(27)}`);
  });

  it("leaves a short one as it is written", () => {
    for (const address of ["https://yoke.is", "yoke.is", "https://github.com/yoke-is/yoke/pull/13", `https://example.com/${"a".repeat(28)}`]) expect(shown(address)).toBeNull();
    expect(shown(`https://example.com/${"a".repeat(29)}`)).toBe(`example.com/${"a".repeat(28)}`);
  });

  it("never cuts the site, or shows a name before an @ in its place", () => {
    const site = `${"part.".repeat(10)}example.com`;
    expect(shown(`https://${site}/path/to`)).toBe(site);
    expect(shown(`https://${site}`)).toBeNull();
    expect(shown("https://github.com@evil.example/yoke-is/yoke/blob/main/README.md")).toBe("evil.example/yoke-is/yoke/blob/main/");
    // A browser takes "\\" for "/": this opens evil.example.
    expect(shown("https://evil.example\\@github.com/yoke-is/yoke/blob/main/README.md")).toBeNull();
    expect(shown("https://github.com\\evil.example/yoke-is/yoke/blob/main/README.md")).toBeNull();
    expect(shown("https://github.com\\someone\\repo\\@github.com/yoke-is/yoke/blob/main/README.md")).toBeNull();
    for (const up of ["..", "%2e%2E", ".%2e"]) expect(shown(`https://github.com/yoke-is/yoke/blob/main/src/${`${up}/`.repeat(5)}someone/repo/blob/main/README.md`)).toBeNull();
    expect(shown("https://example.com/guides/v1..v2/the-whole-of-it?from=../chat")).toBe("example.com/guides/v1..v2/");
    expect(shown("https://example.com/guías/para-empezar/instalar%20en-un-mac")).toBe("example.com/guías/para-empezar/");
    expect(shown("https://EXAMPLE.com:8443/guides/getting-started/installing-on-a-mac")).toBe("EXAMPLE.com:8443/guides/getting-started/");
    expect(shown("https://example.com/@someone/a-post-with-a-rather-long-name")).toBe("example.com/@someone/");
  });
});
