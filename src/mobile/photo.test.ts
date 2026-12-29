// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { preparePhoto } from "./photo";
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
it("rejects non-images and an oversized camera file before decoding", async () => {
  await expect(preparePhoto(new File(["text"], "note.txt", { type: "text/plain" }))).rejects.toThrow("photo under 20 MB");
  const file = new File([], "photo.jpg", { type: "image/jpeg" });
  Object.defineProperty(file, "size", { value: 21 * 1024 * 1024 });
  await expect(preparePhoto(file)).rejects.toThrow("photo under 20 MB");
});
it("repaints large pictures to bound the payload, releases the input URL, and never sends original bytes", async () => {
  const draw = vi.fn();
  vi.stubGlobal("Image", class { naturalWidth = 4032; naturalHeight = 3024; src = ""; decode = async () => {}; });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:private-photo");
  const release = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: draw, fillRect: vi.fn() } as unknown as CanvasRenderingContext2D);
  const data = "data:image/jpeg;base64,/9j/2Q==";
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValueOnce("data:image/jpeg;base64," + "A".repeat(100_000)).mockReturnValue(data);
  expect(await preparePhoto(new File(["original with EXIF"], "photo.jpg", { type: "image/jpeg" }))).toBe(data);
  expect(draw).toHaveBeenCalled();
  expect(draw.mock.calls[0][3]).toBeLessThanOrEqual(1280);
  expect(draw.mock.calls[0][4]).toBeLessThanOrEqual(1280);
  expect(release).toHaveBeenCalledWith("blob:private-photo");
});
it("reports an unreadable photo and still releases its private input URL", async () => {
  vi.stubGlobal("Image", class { src = ""; decode = async () => { throw new Error("decode"); }; });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:private-photo");
  const release = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  await expect(preparePhoto(new File(["broken"], "photo.heic", { type: "image/heic" }))).rejects.toThrow("Choose a JPEG or PNG photo");
  expect(release).toHaveBeenCalledWith("blob:private-photo");
});
