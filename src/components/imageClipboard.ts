export const PNG_URL = "data:image/png;base64,";

export function isShareableImage(picture: string) {
  return /^data:image\/(?:png|jpeg|gif|webp);base64,.+/i.test(picture);
}

export function copyPng(png: string): Promise<void> {
  const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
  const image = new Blob([bytes], { type: "image/png" });
  return navigator.clipboard.write([new ClipboardItem({ "image/png": image })]);
}

/** Start the write on the click that asked for it, even if the displayed image needs decoding. */
export function copyDisplayedImage(image: HTMLImageElement, picture: string): Promise<void> {
  if (picture.startsWith(PNG_URL)) return copyPng(picture.slice(PNG_URL.length));
  const png = image.decode().then(() => new Promise<Blob>((resolve, reject) => {
    if (image.src !== picture || !image.naturalWidth || !image.naturalHeight) {
      return reject(new Error("The image changed or couldn't be loaded."));
    }
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) return reject(new Error("Couldn't draw the image."));
    context.drawImage(image, 0, 0);
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Couldn't copy the image."));
    }, "image/png");
  }));
  // A refused clipboard write may never read the pending image.
  void png.catch(() => {});
  return navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}
