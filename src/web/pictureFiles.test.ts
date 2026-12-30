import { expect, it } from "vitest";
import { pictureFiles } from "./pictureFiles";

it("saves each picture's own bytes under its name, with the format it is in", () => {
  const files = pictureFiles([
    { name: "Option A: dark", data: "data:image/png;base64,aGVsbG8=" },
    { name: "IMG_1.HEIC", data: "data:image/jpeg;base64,dGhlcmU=" },
    { name: "Version 1.2", data: "data:image/webp;base64,aGVsbG8=" },
    { name: " .png", data: "data:image/gif;base64,aGVsbG8=" },
  ]);
  expect(files.map((f) => [f.name, f.type, new TextDecoder().decode(f.bytes)])).toEqual([
    ["Option A- dark.png", "image/png", "hello"],
    ["IMG_1.jpg", "image/jpeg", "there"],
    ["Version 1.2.webp", "image/webp", "hello"],
    ["Picture.gif", "image/gif", "hello"],
  ]);
});

it("refuses anything that isn't a picture a message can hold", () => {
  for (const data of ["data:image/svg+xml;base64,aGVsbG8=", "data:text/html;base64,aGVsbG8=", "yoke-image:p.1.0.9"]) {
    expect(() => pictureFiles([{ name: "A", data }])).toThrow(expect.objectContaining({ kind: "invalid" }));
  }
});
