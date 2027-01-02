const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
export const NAMED = /\.(?:png|jpe?g|gif|webp|heic|avif|tiff?|bmp)$/i;

/** Pictures from a message as files to save, each unchanged and named as Yoke for Mac names it
 *  (`save_pictures` in src-tauri/src/library.rs). The browser tidies what its file system won't take. */
export function pictureFiles(pictures: { name: string; data: string }[]) {
  return pictures.map(({ name, data }) => {
    const [, type, body] = /^data:([^;,]+);base64,(.+)$/is.exec(data) ?? [];
    const ext = EXTENSIONS[type?.toLowerCase() ?? ""];
    if (!ext) throw { kind: "invalid", message: "That isn't a picture Yoke can save." };
    const stem = name.trim().replace(NAMED, "").replace(/[/:\\]/g, "-").trim();
    return { name: `${/[\p{L}\p{N}]/u.test(stem) ? stem : "Picture"}.${ext}`, bytes: Uint8Array.from(atob(body!), (c) => c.charCodeAt(0)), type: type!.toLowerCase() };
  });
}
