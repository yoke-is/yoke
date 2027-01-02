import { blobToBase64 } from "../base64";

export const PNG_URL = "data:image/png;base64,";

export function isShareableImage(picture: string) {
  return /^data:image\/(?:png|jpeg|gif|webp);base64,.+/i.test(picture);
}

const pngBlob = (png: string) => new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: "image/png" });

export function copyPng(png: string): Promise<void> {
  return navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob(png) })]);
}

/** Copy `picture`, a data URL that may still be on its way, as a PNG, the one picture format every
 *  clipboard takes. The write starts on the click that asked for it. */
export function copyPicture(picture: string | Promise<string>): Promise<void> {
  if (typeof picture === "string" && picture.startsWith(PNG_URL)) return copyPng(picture.slice(PNG_URL.length));
  return writePng(Promise.resolve(picture).then((data) => (data.startsWith(PNG_URL) ? pngBlob(data.slice(PNG_URL.length)) : converted(data))));
}

/** `picture`, a data URL of any kind, as a PNG's base64. */
export async function asPngBase64(picture: string): Promise<string> {
  return picture.startsWith(PNG_URL) ? picture.slice(PNG_URL.length) : blobToBase64(await converted(picture));
}

function converted(picture: string): Promise<Blob> {
  const image = new Image();
  image.src = picture;
  return drawnPng(image, picture);
}

/** Start the write on the click that asked for it, even if the displayed image needs decoding. */
export function copyDisplayedImage(image: HTMLImageElement, picture: string): Promise<void> {
  if (picture.startsWith(PNG_URL)) return copyPng(picture.slice(PNG_URL.length));
  return writePng(drawnPng(image, picture));
}

/** `image` as a PNG, once it shows `picture`. */
function drawnPng(image: HTMLImageElement, picture: string): Promise<Blob> {
  return image.decode().then(() => new Promise<Blob>((resolve, reject) => {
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
}

function writePng(png: Promise<Blob>): Promise<void> {
  // A refused clipboard write may never read the pending image.
  void png.catch(() => {});
  return navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}
